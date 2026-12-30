import { defineConfig, devices } from "@playwright/test";
import {
  API_PORT,
  apiEnv,
  EXPORT_WORKER_TOKEN,
  LLM_STUB_PORT,
  legalEnv,
  SITE_PORT,
  SITE_URL,
  WEB_PORT,
  WEB_URL,
} from "./e2e/env.ts";

const root = new URL("../..", import.meta.url).pathname;

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  // Keep browser tests from overwhelming shared CI hosts and local desktops.
  workers: 4,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // Twice Playwright's defaults: on a loaded machine (CI runners, or many local workers each
  // running WebGL in SwiftShader and WebAssembly crypto) several specs came close to them.
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: WEB_URL,
    trace: "retain-on-failure",
    // The suite's browsers are those of a reader who drives the workspace by hand and has opened
    // the task panel's rows once: the workspace keeps the worklist rather than opening the next
    // item by itself (`workspace/openNext.ts`; workspace-entry.spec.ts turns it back on), and the
    // secondary sections of a task (`annotate/sectionsOpen.ts`) show what the specs read there.
    storageState: {
      cookies: [],
      origins: [
        {
          origin: new URL(WEB_URL).origin,
          localStorage: [
            { name: "ygg-workspace-open-next", value: "off" },
            {
              name: "ygg-task-sections",
              value: JSON.stringify({
                "labelmap-display": true,
                "labelmap-range": true,
                "labelmap-frames": true,
                proposals: true,
                corrections: true,
              }),
            },
          ],
        },
      ],
    },
  },
  projects: [
    // `make seed` on the E2E database: the demo project `seed-demo` and its accounts.
    { name: "seed", testMatch: /seed\.setup\.ts$/ },
    {
      name: "chromium",
      dependencies: ["seed"],
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: { args: ["--enable-unsafe-swiftshader"] },
      },
    },
  ],
  // Started in order: the API migrates the database the worker needs.
  webServer: [
    {
      // The stand-in LLM provider every spec shares (`e2e/llm-stub.ts`).
      name: "llm-stub",
      command: "node e2e/llm-stub.ts",
      url: `http://127.0.0.1:${LLM_STUB_PORT}/health`,
      reuseExistingServer: !process.env.CI,
    },
    {
      name: "api",
      command: `apps/web/e2e/api.sh ${API_PORT}`,
      cwd: root,
      env: apiEnv,
      url: `http://127.0.0.1:${API_PORT}/v1/health`,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
    {
      name: "worker",
      command: "uv run ygg-worker",
      cwd: root,
      env: { ...apiEnv, YGG_LOG_LEVEL: "INFO" },
      wait: { stderr: /Worker starting/ },
      reuseExistingServer: !process.env.CI,
    },
    {
      // The hosting server's export worker, as an operator runs it, for export.spec.ts.
      // Its keys stay in .seed/e2e/export-worker across runs; each run's fresh database learns
      // them from its announcement.
      name: "export-worker",
      command: `mkdir -p .seed/e2e/export-worker && uv run ygg-export-worker bundled --url http://127.0.0.1:${API_PORT} --state-dir .seed/e2e/export-worker --wait 5`,
      cwd: root,
      env: { ...apiEnv, YGG_EXPORT_WORKER_TOKEN: EXPORT_WORKER_TOKEN },
      wait: { stderr: /announced the export worker/ },
      reuseExistingServer: !process.env.CI,
    },
    {
      name: "web",
      // Without TurboFan's fast API calls: Node 26's V8 aborts the process ("Lazy deopt after a
      // fast API call with return value is unsupported") when an optimized Buffer.byteLength
      // deoptimizes, which Vite's large module responses trigger mid-suite. NODE_OPTIONS refuses
      // V8 flags, so the flag goes to this one process's node.
      command: "node --no-turbo-fast-api-calls node_modules/vite/bin/vite.js",
      env: {
        YGG_WEB_PORT: String(WEB_PORT),
        YGG_API_URL: `http://127.0.0.1:${API_PORT}`,
        // Modality plugins ingest stub files (src/upload/stub/) for the upload tests.
        VITE_YGG_STUB_INGEST: "1",
      },
      url: `http://127.0.0.1:${WEB_PORT}`,
      reuseExistingServer: !process.env.CI,
    },
    {
      // The landing site, for the terms of use and privacy notice the app links.
      // `--ignore-lock`: no lock file shared with a dev server, and no automatic backgrounding
      // (Astro detaches when it detects a coding agent, which Playwright reads as an exit).
      name: "site",
      command: `pnpm --filter @yggdrasil/landing exec astro dev --host 127.0.0.1 --port ${SITE_PORT} --ignore-lock`,
      cwd: root,
      env: { YGG_SITE_URL: SITE_URL, YGG_APP_URL: WEB_URL, ...legalEnv },
      url: `${SITE_URL}/terms/`,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  ],
});
