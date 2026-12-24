/**
 * Voice captions: live dictation with the SDK's scripted test processor
 * (`sdk/python-processor/examples/scripted-captions`, `ygg-processor serve`) and Chromium's fake
 * microphone (a tone), against the suite's API.
 *
 * One button: on a free-text task that keeps transcripts only, the reader presses Dictate once and
 * the microphone and the session open together (what is said while the processor starts is not
 * lost); a sound wave and the time show beside the button, and the text arrives inside the
 * answer's box, read-only meanwhile; pressing Dictate again puts the final text in the answer
 * (autosaved, undone and redone with the workspace's Undo) and no audio is stored anywhere. On a
 * task that keeps voices, the dictation's recording is an encrypted WAV asset the answer lists,
 * which plays back in the panel after a reload and is exported with the answer. A study's
 * free-text task, with the study open (its series side by side), dictates the same way.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect, type Locator, test } from "@playwright/test";
import { ok } from "../../../scripts/seed/client.ts";
import { expectNoViolations } from "./axe.ts";
import { API_PORT, apiEnv, WEB_URL } from "./env.ts";
import { type E2eDescriptor, FreshProject } from "./fresh.ts";
import {
  chooseExportSelection,
  expectSynced,
  signInWithOtp,
  stateDataChecked,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { openSeries, uploadPhantom } from "./phantom.ts";
import { enableViewerHooks, LOCAL_SERVICES_ARGS } from "./viewer.ts";

const root = new URL("../../..", import.meta.url).pathname;
const EXAMPLE = `${root}sdk/python-processor/examples/scripted-captions`;
const DESCRIPTOR_FILE = `${EXAMPLE}/descriptor.json`;
const SCRIPT = "Hypodense lesion in segment four, about two centimetres.";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "ct",
      plugin: "ygg.volume@1",
      name: "CT",
      formats: ["dicom"],
      deid: { profile: "ps3.15-basic", options: ["clean-descriptors"] },
      layout: "mpr",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "finding",
      name: "Finding",
      type: "ygg.value.text@1",
      level: "series",
      modality: "ct",
    },
    {
      id: "report",
      name: "Report",
      type: "ygg.value.text@1",
      level: "series",
      modality: "ct",
      config: { multiline: true, voice: "transcript-and-audio" },
    },
    // A study's task: the study opens with its series side by side, no one series open.
    { id: "impression", name: "Impression", type: "ygg.value.text@1", level: "study" },
  ],
  processors: [
    {
      id: "captions",
      trigger: "interactive",
      access: "per-job",
      outputs: [
        { output: "caption", task: "finding" },
        { output: "caption", task: "report" },
        { output: "caption", task: "impression" },
      ],
    },
  ],
});

test.use({
  launchOptions: {
    args: [
      ...LOCAL_SERVICES_ARGS,
      // A fake microphone (a beep) that the page may use without a prompt.
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
    ],
  },
  permissions: ["microphone"],
});

/**
 * Dictates on a task with the one button: pressed, the sound wave and the time show beside it and
 * the text heard so far arrives inside the box (read-only meanwhile); pressed again, the final
 * text is the box's. Returns the box.
 */
async function dictate(task: Locator, name: string, before = ""): Promise<Locator> {
  const panel = task.locator('[data-guide="dictation"]');
  const toggle = panel.locator('[data-guide="dictation-toggle"]');
  const box = task.getByRole("textbox", { name });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(panel.locator('[data-guide="dictation-wave"]')).toBeVisible();
  await expect(panel.locator('[data-guide="dictation-time"]')).toHaveText(/0:\d\d$/);
  await expect(panel.locator('[data-guide="dictation-announce"]')).toHaveText("Listening");
  // Partial text arrives in the box while the reader still speaks: a word per half second.
  await expect(box).toHaveValue(new RegExp(`^${before}Hypodense lesion`), { timeout: 120_000 });
  await expect(box).toBeDisabled();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  // The fake microphone's tone moves the wave.
  await expect
    .poll(async () =>
      Number(await panel.locator('[data-guide="dictation-wave"]').getAttribute("data-level")),
    )
    .toBeGreaterThan(0);
  await toggle.click();
  await expect(box).toHaveValue(`${before}${SCRIPT}`, { timeout: 30_000 });
  await expect(box).toBeEnabled();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(panel.locator('[data-guide="dictation-wave"]')).toHaveCount(0);
  await expect(panel.locator('[data-guide="dictation-announce"]')).toHaveText("Stopped");
  return box;
}

test("dictation: one button, live text in the box, autosaved, voices kept only where the task says", async ({
  page,
}, testInfo) => {
  test.setTimeout(420_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    const signedOut = message.text().includes("status of 401 (Unauthorized)");
    if (message.type() === "error" && !signedOut) errors.push(message.text());
  });
  await page.addInitScript(enableViewerHooks);

  const { project } = await FreshProject.createActive("captions", MANIFEST, ["Modena"]);
  const bytes = readFileSync(DESCRIPTOR_FILE);
  await project.registerProcessor(
    "captions",
    JSON.parse(bytes.toString("utf8")) as E2eDescriptor,
    undefined,
    bytes,
  );
  const keys = testInfo.outputPath("processor-keys.json");
  const settings = project.processorSettings(keys);
  const work = testInfo.outputPath("work");
  mkdirSync(work, { recursive: true });

  let processor: ChildProcess | undefined;
  let log = "";
  try {
    processor = spawn(
      "uv",
      ["run", "ygg-processor", "serve", "scripted_captions:handle", "--wait", "5"],
      {
        cwd: EXAMPLE,
        env: {
          ...process.env,
          YGG_PROCESSOR_URL: `http://127.0.0.1:${API_PORT}`,
          YGG_PROCESSOR_ID: settings.id,
          YGG_PROCESSOR_TOKEN: settings.token,
          YGG_PROCESSOR_KEYS: keys,
          YGG_PROCESSOR_DESCRIPTOR: DESCRIPTOR_FILE,
          YGG_PROCESSOR_ROOT: settings.root,
          YGG_PROCESSOR_STATE: testInfo.outputPath("processor-state.json"),
          YGG_PROCESSOR_WORK_DIR: work,
        },
      },
    );
    processor.stdout?.on("data", (data: Buffer) => {
      log += data.toString();
    });
    processor.stderr?.on("data", (data: Buffer) => {
      log += data.toString();
    });

    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await uploadPhantom(page, project, testInfo, "CAP-001");
    await page.goto("/");
    await unlockWithDeviceKey(page, project.admin.device);
    const seriesId = await openSeries(page, project, true);
    const finding = page.locator('[data-guide="task-finding"]');
    const report = page.locator('[data-guide="task-report"]');
    // The study's questions come first; the series' are the next group.
    await page.getByRole("button", { name: "Next task" }).first().click();
    await expect(finding).toBeVisible();
    const { api } = project.admin.session;
    /** Every derived asset of the project, read from the database (no route lists them). */
    const derivedAssets = () => {
      const script =
        "import json, os, sys, psycopg\n" +
        "url = os.environ['YGG_DATABASE_URL'].replace('+psycopg', '')\n" +
        "with psycopg.connect(url) as db:\n" +
        '    rows = db.execute("select id::text from assets where project_id = %s' +
        " and role = 'derived' order by id\", (sys.argv[1],)).fetchall()\n" +
        "print(json.dumps([row[0] for row in rows]))\n";
      return JSON.parse(
        execFileSync("uv", ["run", "--quiet", "python", "-c", script, project.id], {
          cwd: root,
          env: { ...process.env, ...apiEnv },
          encoding: "utf8",
        }),
      ) as string[];
    };
    const answerOf = async (task: string) =>
      (await project.annotations(seriesId)).find(({ row }) => row.task.startsWith(`${task}@`));

    await test.step("one button: no note, a dictation placeholder in the empty box", async () => {
      await expect(page.locator('[data-guide="dictation-voice"]')).toHaveCount(0);
      await expect(page.locator('[data-guide="dictation-talk"]')).toHaveCount(0);
      await expect(finding.getByRole("textbox", { name: "Finding" })).toHaveAttribute(
        "placeholder",
        "Start dictating…",
      );
      await expectNoViolations(page);
    });

    await test.step("dictate: text arrives in the box, goes in on stop; autosaved, undoable", async () => {
      const box = await dictate(finding, "Finding");
      await expectNoViolations(page);
      // The workspace's Undo takes the dictation out, Redo puts it back.
      await page.locator('[data-guide="undo"]').click();
      await expect(box).toHaveValue("");
      await page.locator('[data-guide="redo"]').click();
      await expect(box).toHaveValue(SCRIPT);
      await expectSynced(page);
      await expect
        .poll(async () => (await answerOf("finding"))?.payload.body)
        .toEqual({
          text: SCRIPT,
        });
      const saved = await answerOf("finding");
      expect(saved?.row.provenance.actor.kind).toBe("user");
      // Nothing of the voice is stored: no asset, no recording listed.
      expect(derivedAssets()).toEqual([]);
      await expect(finding.locator('[data-guide="dictation-recordings"]')).toHaveCount(0);
    });

    await test.step("transcript and audio: the kept dictation's recording is stored", async () => {
      // Dictating here ends the other task's session.
      await dictate(report, "Report");
      await expect(report.locator('[data-guide="dictation-recording"]')).toHaveCount(1, {
        timeout: 30_000,
      });
      await expectSynced(page);
      await expect
        .poll(async () => (await answerOf("report"))?.payload.body as { text?: string })
        .toMatchObject({ text: SCRIPT });
      const body = (await answerOf("report"))?.payload.body as {
        recordings: { asset: string; mediaType: string; size: number; duration: number }[];
      };
      expect(body.recordings).toHaveLength(1);
      const [recording] = body.recordings;
      expect(recording?.mediaType).toBe("audio/wav");
      expect(recording?.duration).toBeGreaterThan(1);
      const wav = await project.readAsset(recording?.asset ?? "");
      expect(Buffer.from(wav.subarray(0, 4)).toString("latin1")).toBe("RIFF");
      expect(wav.length).toBe(recording?.size);
      expect(derivedAssets()).toEqual([recording?.asset]);
    });

    await test.step("after a reload, the recording plays back in the panel", async () => {
      await page.reload();
      await unlockHere(page);
      await expect(report.getByRole("textbox", { name: "Report" })).toHaveValue(SCRIPT, {
        timeout: 30_000,
      });
      const item = report.locator('[data-guide="dictation-recording"]');
      await expect(item).toHaveText(/^Recording 1 \(\d+(\.\d)? s\)$/);
      await item.locator('[data-guide="dictation-play"]').click();
      await expect(item).toHaveAttribute("data-playing", "true", { timeout: 15_000 });
      await expect(item).not.toHaveAttribute("data-playing", "true", { timeout: 30_000 });
      await expectNoViolations(page);
    });

    await test.step("ended sessions complete their jobs; none was granted a key", async () => {
      await expect
        .poll(
          async () =>
            ok(
              await api.GET("/v1/projects/{project_id}/jobs", {
                params: { path: { project_id: project.id } },
              }),
              "listing jobs",
            ).items.map((job) => `${job.session}:${job.status}`),
          { timeout: 30_000 },
        )
        .toEqual(["true:succeeded", "true:succeeded"]);
      const audit = ok(
        await api.GET("/v1/projects/{project_id}/audit", {
          params: { path: { project_id: project.id }, query: { limit: 1000 } },
        }),
        "reading the audit",
      );
      const actions = audit.map((event) => event.action);
      expect(actions).not.toContain("job.grant");
      // Version 1 already keeps voices on a task: audited when it was published.
      expect(actions).toContain("manifest.voice-audio");
    });

    await test.step("the export holds both transcripts and the recording", async () => {
      await page.getByRole("link", { name: project.title }).first().click();
      await page.locator('[data-guide="project-releases"]').click();
      await expect(page.locator('[data-guide="export-page"]')).toBeVisible();
      await page.locator('[data-guide="export-register-bundled-open"]').click();
      const dialog = page.locator('[data-guide="export-register-bundled"]');
      await dialog.locator('[data-guide="export-register-submit"]').click();
      await expect(dialog.getByRole("status")).toContainText("Registered.");
      await dialog.locator('[data-guide="export-register-done"]').click();
      await chooseExportSelection(page);
      await expect(page.locator('[data-guide="export-tree-patient"]')).toHaveCount(1, {
        timeout: 30_000,
      });
      await page.getByRole("button", { name: "Select all shown" }).click();
      const tasks = page.locator('[data-guide="export-task"]');
      for (const name of ["Finding", "Report"]) {
        await tasks.getByText(name, { exact: true }).click();
        await expect(tasks.getByRole("checkbox", { name, exact: true })).toBeChecked();
      }
      await page.locator('[data-guide="export-card"]').getByLabel("Title").fill("Captions");
      await page.locator('[data-guide="export-licence"]').getByRole("textbox").fill("CC BY 4.0");
      await stateDataChecked(page);
      await page.getByRole("button", { name: /^Export 1 patient, .* and 2 annotations$/ }).click();
      await expect(page.locator('[data-guide="export-started"]')).toBeVisible({
        timeout: 60_000,
      });
      const exports = ok(
        await api.GET("/v1/projects/{project_id}/exports", {
          params: { path: { project_id: project.id } },
        }),
        "listing exports",
      );
      const exportId = exports.items[0]?.id ?? "";
      const row = page.locator(`[data-guide="export-row"][data-export="${exportId}"]`);
      await expect(row).toHaveAttribute("data-status", "ready", { timeout: 150_000 });
      await row.locator('[data-guide="export-copy-link"]').click();
      const link = await page
        .getByRole("dialog")
        .locator('[data-guide="export-link-value"] input')
        .inputValue();
      const token = link.split("/x/")[1] ?? "";
      const response = await fetch(`${WEB_URL}/x/${token}/1`, { redirect: "follow" });
      expect(response.status).toBe(200);
      const path = testInfo.outputPath("captions.zip");
      writeFileSync(path, new Uint8Array(await response.arrayBuffer()));
      const script =
        "import base64, csv, io, json, sys, zipfile\n" +
        "z = zipfile.ZipFile(sys.argv[1])\n" +
        "names = z.namelist()\n" +
        "print(json.dumps({\n" +
        "  'tables': {n: list(csv.DictReader(io.StringIO(z.read(n).decode())))\n" +
        "    for n in names if n.startswith('tables/tasks/') and n.endswith('.csv')},\n" +
        "  'files': {n: base64.b64encode(z.read(n)).decode()\n" +
        "    for n in names if n.startswith('annotations/assets/')},\n" +
        "}))\n";
      const archive = JSON.parse(
        execFileSync("python3", ["-c", script, path], { encoding: "utf8" }),
      ) as {
        tables: Record<string, Record<string, string>[]>;
        files: Record<string, string>;
      };
      const first = (task: string) => archive.tables[`tables/tasks/${task}.csv`]?.[0] ?? {};
      expect(first("finding").text).toBe(SCRIPT);
      expect(first("finding")).not.toHaveProperty("text.recordings");
      const reported = first("report");
      expect(reported.text).toBe(SCRIPT);
      const [listed] = JSON.parse(reported["text.recordings"] ?? "[]") as {
        path: string;
        mediaType: string;
      }[];
      expect(listed?.mediaType).toBe("audio/wav");
      expect(listed?.path).toMatch(/^annotations\/assets\/[0-9a-f-]+\.wav$/);
      // The recording and its metadata document; nothing of the transcript-only task.
      expect(Object.keys(archive.files).sort()).toEqual(
        [listed?.path, listed?.path.replace(/\.wav$/, ".json")].sort(),
      );
      const exported = Buffer.from(archive.files[listed?.path ?? ""] ?? "", "base64");
      expect(exported.subarray(0, 4).toString("latin1")).toBe("RIFF");
    });

    await test.step("a study's free-text task: dictation with the study open", async () => {
      const { studyId } = ok(
        await api.GET("/v1/projects/{project_id}/series/{series_id}", {
          params: { path: { project_id: project.id, series_id: seriesId } },
        }),
        "reading the series",
      );
      await page.goto("/");
      await unlockWithDeviceKey(page, project.admin.device);
      await page.goto(`/projects/${project.id}/workspace?item=${studyId}&mode=annotate`);
      const impression = page.locator('[data-guide="task-impression"]');
      await dictate(impression, "Impression");
      await expectSynced(page);
    });
  } finally {
    processor?.kill("SIGINT");
    await testInfo.attach("processor.log", { body: log, contentType: "text/plain" });
  }
  expect(errors).toEqual([]);
});
