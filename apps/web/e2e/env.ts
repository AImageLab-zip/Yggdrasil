import { readFileSync } from "node:fs";

/**
 * The E2E suite runs its own API, worker and web server on ports beside the dev ones, against
 * its own database (`ygg_e2e`) on the compose Postgres, so it never touches dev data or dev
 * rate-limit windows. Mail goes to the shared Mailpit; every test uses fresh addresses.
 *
 * The production smoke test (`deploy/smoke.sh`, `e2e-prod/`) points the same helpers at the
 * production stack: `YGG_E2E_WEB_URL` and `YGG_E2E_API_URL` (both the app's HTTPS URL),
 * `YGG_MAILPIT_API`, and `YGG_E2E_ADMIN` (the `ygg-admin` command, as a JSON array).
 */
export const WEB_PORT = 5180;
export const API_PORT = 8180;
export const WEB_URL = process.env.YGG_E2E_WEB_URL ?? `http://localhost:${WEB_PORT}`;
/**
 * The landing site and docs (`astro dev`), whose terms of use and privacy notice the app links:
 * the API names them from `YGG_SITE_URL`.
 */
export const SITE_PORT = 4380;
export const SITE_URL = process.env.YGG_E2E_SITE_URL ?? `http://127.0.0.1:${SITE_PORT}`;
/** Where Node reaches the API (the browser always uses the web server's `/v1`). */
export const API_URL = process.env.YGG_E2E_API_URL ?? `http://127.0.0.1:${API_PORT}`;
export const MAILPIT_API = process.env.YGG_MAILPIT_API ?? "http://127.0.0.1:8025/api/v1";
/** The `ygg-admin` command line: `uv run` against the E2E database unless overridden. */
export const ADMIN_COMMAND: readonly string[] = process.env.YGG_E2E_ADMIN
  ? (JSON.parse(process.env.YGG_E2E_ADMIN) as string[])
  : ["uv", "run", "ygg-admin"];

/** The institution running the suite's installation (`YGG_INSTITUTION_NAME`). */
export const INSTITUTION = "E2E Institute of Imaging";

/**
 * The stand-in LLM provider (OpenAI-compatible, `llm-stub.ts`) that Playwright starts for the
 * whole run: the suite never calls a real provider. `YGG_E2E_LLM_PORT` moves it, on a machine where
 * another run holds the port: Playwright would otherwise use that one's answers.
 */
export const LLM_STUB_PORT = Number(process.env.YGG_E2E_LLM_PORT ?? 8189);

/**
 * The installation's legal texts, filled in: public sign-up is closed without them. The API and the
 * landing site read the same.
 */
export const legalEnv: Record<string, string> = {
  YGG_OPERATOR: INSTITUTION,
  YGG_OPERATOR_ADDRESS: "1 Example Street",
  YGG_OPERATOR_EMAIL: "operator@e2e.example.org",
  YGG_OPERATOR_COURTS: "Example Town",
  YGG_PRIVACY_DPO: "dpo@e2e.example.org",
  YGG_PRIVACY_BASIS_RESEARCH: "Art. 6(1)(e)",
  YGG_PRIVACY_BASIS_ACCOUNTS: "Art. 6(1)(b)",
  YGG_PRIVACY_BASIS_REQUESTS: "Art. 6(1)(b)",
  YGG_PRIVACY_BASIS_SECURITY: "Art. 6(1)(f)",
  YGG_PRIVACY_ACCOUNT_RETENTION: "deleted when you ask the operator",
  YGG_PRIVACY_LOG_RETENTION: "30 days",
  YGG_PRIVACY_BACKUP_RETENTION: "90 days",
  YGG_PRIVACY_HOSTING: "the test machine",
  YGG_PRIVACY_EMAIL_PROVIDER: "Mailpit",
};

/** API settings for every server process and `ygg-admin` call of the suite. */
export const apiEnv: Record<string, string> = {
  YGG_DATABASE_URL: "postgresql://ygg:ygg@127.0.0.1:5432/ygg_e2e",
  YGG_WEB_ORIGINS: JSON.stringify([WEB_URL]),
  // A bucket of its own (e2e/api.sh's storage-bootstrap creates it): the API tests set the dev
  // bucket's CORS to the dev origin only, which would refuse this suite's uploads when both run
  // at once.
  YGG_S3_BUCKET: "ygg-e2e",
  // Every test signs in from 127.0.0.1; per-IP limits would trip across a run.
  YGG_AUTH_REQUESTS_PER_IP: "100000",
  // The seeded accounts (`seeded.ts`) sign in from many tests.
  YGG_OTP_REQUESTS_PER_EMAIL: "100000",
  // …from every network together (the sign-in rate limit's second limit, 20 an hour by default).
  YGG_OTP_REQUESTS_PER_EMAIL_TOTAL: "100000",
  // Requests are submitted from 127.0.0.1 by many tests and runs.
  YGG_PROJECT_REQUESTS_PER_IP: "100000",
  YGG_PROJECT_REQUESTS_REPLY_TO: "projects@e2e.example.org",
  // Public sign-up on (signup.spec.ts), from 127.0.0.1 by many runs, with a quick proof of work.
  YGG_PUBLIC_SIGN_UP: "true",
  YGG_SIGN_UP_PER_IP: "100000",
  YGG_SIGN_UP_PER_DAY: "100000",
  YGG_SIGN_UP_PROOF_DIFFICULTY: "5000",
  // The setup wizard's assistant purposes and the guided setup's assistant, on the stand-in.
  YGG_LLM_PROVIDER: "openai",
  YGG_LLM_BASE_URL: `http://127.0.0.1:${LLM_STUB_PORT}/v1`,
  YGG_LLM_MODEL: "e2e-stub",
  YGG_LOG_LEVEL: "WARNING",
  YGG_SITE_URL: SITE_URL,
  // The institution the app names in its header and on catalog badges.
  YGG_INSTITUTION_NAME: INSTITUTION,
  ...legalEnv,
  // Multipart from 6 MiB in parts of 5 MiB (S3's minimum), so uploads test both paths cheaply.
  YGG_UPLOAD_MULTIPART_THRESHOLD_BYTES: String(6 * 2 ** 20),
  YGG_UPLOAD_PART_SIZE_BYTES: String(5 * 2 ** 20),
};

/**
 * The instance token of the hosting server's export worker: the one `deploy/dev.env` gives every
 * development API, which the suite's API reads too (it runs from the repository root).
 */
export const EXPORT_WORKER_TOKEN =
  /^YGG_EXPORT_WORKER_TOKEN=(.+)$/m
    .exec(readFileSync(new URL("../../../deploy/dev.env", import.meta.url), "utf8"))?.[1]
    ?.trim() ?? "";

/** Device keys of the accounts `make seed` creates in the E2E database (`seed.setup.ts`). */
export const SEED_DIR = new URL("../../../.seed/e2e", import.meta.url).pathname;
