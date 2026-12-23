# CLAUDE.md

Orientation for AI agents. Short on purpose: the spec and the decisions live in `docs/`.

## What this is

Yggdrasil 4: an AGPL-3.0, zero-knowledge platform to collect, view, annotate, process and export medical images ("Yggdrasil by AImageLab"). Browsers de-identify and encrypt; the server stores only ciphertext plus the metadata listed in spec §4 (and, as the one documented exception, export archives until they expire). It is a from-scratch rewrite: never copy code, config or docs from Yggdrasil 3.

| Read | For |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | Binding technical decisions and recorded deviations from the spec. Do not relitigate them |
| [docs/spec/yggdrasil-4-platform-specification.md](docs/spec/yggdrasil-4-platform-specification.md) | Product behaviour (source of truth). Read only the sections your change touches |

## Workflow

A change is one branch off `dev`, `make check` (and the E2E specs it touches), and one PR into `dev`, squash-merged once its light checks pass (sign-off, workflows, secrets, dependencies: the full suites do not run on PRs into `dev`); `dev` deploys itself to the dev mirror. `main` is what runs live: it changes only by a PR from `dev` (a merge commit), on which the whole CI runs (API, SDK, web, landing, E2E, smoke, reproducible images); once merged, it schedules a maintenance window and deploys at its start. A change to a decision in `docs/architecture.md` edits it in the same PR, with the reason.

## Working with agents (token budget)

- **Subagent model by task.** Routine work runs on Sonnet: running tests and E2E specs, merging, watching CI and deploys, renders and screenshots, mechanical edits. Opus is for design (UI/UX), architecture and non-trivial code. Run heavy agents one at a time.
- **Short reports.** A subagent returns a pass/fail line per check, the PR or commit, and a summary of the diff: never full logs, test output or file dumps. Point to log files instead (`tail` them when needed).
- **One session per piece of work.** Start a fresh session for each PR rather than continuing one long conversation; hand over through the PR description and the project note, not the chat history.
- **Find code with the graph.** A code-only graphify graph of `dev` lives in `~/Lab/ygg-graph` (refresh: `git -C ~/Lab/ygg-graph checkout --detach origin/dev && (cd ~/Lab/ygg-graph && graphify update .)`). Use `graphify explain "<symbol>"` and `graphify path "<A>" "<B>"` with `--graph ~/Lab/ygg-graph/graphify-out/graph.json` for callers and callees; free-text `graphify query` is too noisy to rely on.

## Layout

| Path | Contents |
| --- | --- |
| `apps/api` | FastAPI server, package `ygg_api` (uv workspace member) |
| `apps/web` | React SPA (Vite), package `@yggdrasil/web` |
| `apps/landing` | Landing page and docs (Astro + Starlight), package `@yggdrasil/landing` |
| `apps/cli` | The `ygg` bulk-upload command line (TypeScript, compiled with Deno), package `@yggdrasil/cli` |
| `packages/*`, `plugins/*`, `specs/`, `sdk/` | TS libraries, plugins, public contracts and the Python processor SDK |
| `examples/plugin-template` | The template catalog plugin (`org.example.rating@1`): one ES module built against the published plugin API (`packages/plugin-api`, versioned on its own) |
| `scripts/` | Development scripts (`@yggdrasil/scripts`): the demo seed, processor registration and runs on it |
| `deploy/` | `compose.dev.yml` (Postgres, RustFS, Mailpit; Garage in profile `garage`, SeaweedFS in profile `s3-compat`), `dev.env` (dev-only credentials), `garage/`, `seaweedfs/`; production: `compose.yml`, `compose.garage.yml` (Garage instead of RustFS), `compose.external-s3.yml`, `docker/` (images), `caddy/`, `.env.example`, `init-env.sh`, `smoke.sh`, `restore-drill.sh`, `reproducible.sh`, `upgrade.sh` (backup, rehearsal, go live, recovery; the CD workflow's), `compose.mirror.yml` (the dev mirror: Mailpit instead of SMTP); `runners/` (this repository's self-hosted runners: sandboxed CI, guarded deploy) |
| `docs/` | Spec, architecture decisions, security review, spikes |

## Commands

```bash
make setup      # pnpm install + uv sync --all-packages
make dev-up     # start services, migrate, create and configure the bucket (idempotent; after setup)
make check      # lint + typecheck + tests (what PRs must pass)
make e2e        # Playwright suite (after dev-up; runs its own API :8180, worker, bundled export worker (state in .seed/e2e/export-worker), web :5180 and landing site :4380 on database ygg_e2e, dropped, migrated and seeded each run with device keys in .seed/e2e; YGG_E2E_KEEP=1 keeps it)
make fmt        # Biome + ruff fixes
make gen        # regenerate code, YGG1 and volume geometry test vectors, de-identification rules (downloads the pinned DICOM standard once), apps/web/src/api/schema.d.ts and the en catalog (commit the output; CI checks for drift)
make dev-api    # API on 127.0.0.1:8000
make dev-web    # web on :5173; open http://localhost:5173 (WebAuthn needs a hostname)
pnpm --filter @yggdrasil/ui dev   # design-system gallery on :5174 (both themes)
pnpm --filter @yggdrasil/landing dev    # landing page and docs on :4321 (build-time YGG_SITE_URL, YGG_APP_URL, … in apps/landing/src/config.ts)
pnpm --filter @yggdrasil/landing test   # astro build + link checker; `… a11y` then runs axe on dist/ (both themes, phone width)
YGG_LANDING_SCREENSHOT=1 YGG_LANDING_DATA=<folder> pnpm --filter @yggdrasil/web exec playwright test landing-screenshots   # the landing page's pictures and hero video from the E2E stack on public datasets (layout in the spec's header; needs ImageMagick's magick, ffmpeg and uv)
YGG_LANDING_WORKSPACE=<ToothFairy3 folder> pnpm --filter @yggdrasil/web exec playwright test landing-workspace --no-deps   # the landing page's workspace recording, on a public dental CBCT (the spec's header; a GPU, ffmpeg, a Python with numpy, nibabel and Pillow)
make migrate    # ygg-admin migrate; new revision: uv run alembic revision --autogenerate --rev-id NNNN -m "…"
make worker     # Procrastinate worker (ygg-worker)
make seed       # encrypted demo project `seed-demo` with synthetic DICOM/NIfTI/PNG, plus the open demo project `seed-open-demo` (a published reference reading, a public task's landmark and the SDK's threshold processor's proposal, run with uv) and its visitor, the demo account visitor@seed.example.org (after dev-up; idempotent; replaces pre-YGG1-1.1 data; device keys in .seed/, which E2E helpers put into a browser's IndexedDB)
uv run ygg-admin create-superadmin <email>   # bootstrap a superadmin (signs in by OTP; a passkey is optional)
uv run ygg-admin create-user [--demo] <email>   # an ordinary account for development (invitations create them in normal use); --demo: a demo account, as the public sign-up makes
uv run ygg-admin create-project --slug s --title t --admin-email <email>   # a project shell, as a superadmin creates one
uv run ygg-admin reset-identity <email> [--remove-passkeys] [--force]   # clear an account's keys and end its sessions (and its passkeys: a lost authenticator); refused for a project's only admin unless --force; admins then re-share after comparing safety codes (people can also start over themselves on the unlock screen)
uv run ygg-admin restore-keys <email>        # put back the bundle and slots the account's last change replaced (again: undo)
YGG_PERF=1 uv run pytest apps/api/tests/test_perf.py -s   # opt-in index-scale benchmark (also e2e/perf.spec.ts: a large CT; test_export_worker.py: a 4 GiB export's peak RSS)
YGG_REQUIRE_INTEROP=1 uv run pytest sdk/python-processor/tests/test_crypto_interop.py sdk/python-processor/tests/test_labelmap_interop.py   # the live TypeScript/Python check, failing without Node (as CI)
node apps/web/scripts/describe-bench.ts --key-file <path> [--budget-usd 2] [--out f.json] claude-haiku-5-5 claude-opus-5-5=liver-ct   # the "Describe your project" benchmark against a live provider (paid: never in CI; hard cap from prices.json; architecture §40)
YGG_TOTALSEG_CT=<public CT .nii.gz> pnpm --filter @yggdrasil/web exec playwright test e2e/totalsegmentator.spec.ts   # opt-in: the TotalSegmentator image (ygg-totalseg) on a real CT, proposal accepted (examples/totalsegmentator/README.md)
uv run ygg-processor keygen|check|run|serve module:function   # the processor SDK's CLI (sdk/python-processor/README.md); check/run/serve need --root <project root> (the register dialog shows it) or --tofu; serve answers interactive sessions with a handler (examples/region-grow; dictation: examples/scripted-captions)
uv run ygg-processor pair CODE --url <app URL> [--descriptor f]   # a processor run by another institution joins with the admin's pairing code ("Pair with a code"; ygg-export-worker pair for export workers): keys made if missing, token kept in <keys>.token, run settings printed
pnpm --filter @yggdrasil/plugin-template build   # the template catalog plugin's package in examples/plugin-template/dist (add both files in the console's Plugins section)
uv run ygg-export-worker descriptor [--plugins]|check|run [--output-dir d]   # the export worker (same SDK, keys from ygg-processor keygen; register the `descriptor` output byte for byte; --plugins adds installed exporter plugins' formats)
node scripts/processor.ts register|series|job|status    # processors on seed-demo as its admin (after make seed); register prints the root
deno run -A apps/cli/src/main.ts login|projects|upload …   # the `ygg` bulk-upload command line from source (--server http://localhost:5173; keys and kept uploads in YGG_CONFIG_DIR, default ~/.config/yggdrasil)
cd apps/cli && deno task compile   # the standalone `ygg` binary in apps/cli/dist (E2E uses it with YGG_CLI_BINARY, else `deno run`)
make export-worker   # the bundled export worker against YGG_EXPORT_WORKER_URL (default :8000; token in deploy/dev.env, keys in .seed/export-worker)
node scripts/export.ts register|start|status   # export workers (--bundled or --keys) and exports on seed-demo as its admin, until the Export page (YGG_SEED_API_URL: another stack)
make images     # production images yggdrasil-api:local, yggdrasil-web:local and yggdrasil-export-worker:local (deploy/docker)
make smoke      # deploy/compose.yml with self-signed TLS on *.ygg.localhost (ports 8443/8080/18025) + apps/web/e2e-prod; tears down after (on RustFS; YGG_SMOKE_S3=garage: on Garage via compose.garage.yml; YGG_SMOKE_S3=seaweedfs: on SeaweedFS via compose.external-s3.yml)
docker compose -f deploy/compose.dev.yml --profile otel up -d otel-collector   # a collector printing OTLP traces and metrics (127.0.0.1:4318; `… logs -f otel-collector`); then YGG_OTEL_ENDPOINT=http://127.0.0.1:4318 make dev-api (export worker: OTEL_EXPORTER_OTLP_ENDPOINT)
make test-s3    # the API's tests against SeaweedFS instead of RustFS (compose.dev.yml profile s3-compat; after dev-up)
make test-garage   # the API's tests against Garage instead of RustFS (profile garage, its admin API included; after dev-up)
deploy/restore-drill.sh   # backup, destroy, restore into a fresh stack; a member opens an image and an annotation (same ports as smoke)
deploy/upgrade.sh [--rehearse-only|--window <id>|--rollback|--drill]   # upgrade a stack (its checkout's deploy/.env) to the checked-out commit; .github/workflows/cd.yml runs it on the dev mirror for every push to dev and live in a maintenance window for every push to main (deploy/runners/README.md)
deploy/reproducible.sh [api|web|export-worker]   # build each image twice without cache and compare digests (lists differing files)
uv run ygg-admin sweep-exports   # the export sweep now (after a restore: ends ready exports whose archives are gone)
uv run ygg-admin backup <dir> [--prune]   # database dump + bucket objects without exports/ + manifest.json, incremental (production: docker compose … run --rm --no-deps -v /srv/backup:/backup api ygg-admin backup /backup; pg_dump/pg_restore 17 on PATH)
uv run ygg-admin restore <dir> --yes      # verify, replace the database, migrate, upload missing objects, export sweep (api, worker, export-worker stopped)
```

API settings are `YGG_*` environment variables (`apps/api/src/ygg_api/settings.py`); run from the repository root, the API also reads `deploy/dev.env` and `.env`.

Dev services listen on 127.0.0.1:
- Postgres on 5432 (`ygg`/`ygg`, database `ygg`).
- RustFS S3 on 3900: region `us-east-1`, bucket `ygg-dev` (shared by the dev app and the API tests; export archives under `exports/`) and bucket `ygg-e2e` (the E2E suite's, created by its API's `storage-bootstrap`, so the API tests' CORS reset never refuses its :5180 uploads), key in `deploy/dev.env`.
- Garage (profile `garage`, `make test-garage`): S3 on 3910, admin API on 3913, bucket `ygg-garage`, its own key in `deploy/garage/dev.env`.
- Mailpit: SMTP on 1025, UI and API on 8025.

Production: `deploy/compose.yml` with settings in `deploy/.env` and secrets in `deploy/secrets/` (`deploy/init-env.sh` writes both, `--missing` adds a newer release's secrets; `.env.example` documents them); the hosting server's export worker runs by default (`YGG_EXPORT_WORKER_REPLICAS=0` turns it off); the install guide is `apps/landing/src/content/docs/docs/install.mdx`.

## Invariants

- **Plaintext patient data and private keys never reach the server**, but for the two documented exceptions below.
  - In the browser, private keys live only in the crypto worker.
  - Plaintext lives only in memory: never in Blob, File, object URLs, Cache, localStorage or unencrypted IndexedDB.
  - The API never decrypts, exports included.
  - **Documented exception 1: export archives** (`docs/architecture.md` §18). An export worker decrypts what an admin granted and stores a plain zip under the bucket's `exports/` prefix, with a fixed expiry, after which the purge deletes it. Nothing else stores plaintext server-side.
  - **Documented exception 2: open projects** (`docs/architecture.md` §4.10). A project its admin made open at setup (an `escrow` log record before epoch 1, never later) has every epoch key also wrapped to the server's escrow key (`YGG_OPEN_PROJECTS_KEY`), so the server can wrap it to members; the API still never decrypts. Clients wrap to the server only when their verified log has that record, never on the server's `open` flag, and every other project keeps the guarantees above. Since YGG1 1.11 the server of an open project also admits invitees (`escrow-admission`, never an admin, never a key change) and removals need no rotation there; clients accept those records only when their verified log has the `escrow` and `escrow-signer` records.
- **Annotation work autosaves, always; no Save buttons.** Every answer, shape and stroke goes to an encrypted device draft, then to the server, and survives tab close, crash, offline, Lock, sign-out and session expiry (work held in page memory registers `beforeLock` in `crypto/keys.ts` to reach its device draft before the keys lock). Submit is the spec §6 status change, not a save. Local unsaved form text autosaves too. `pnpm --filter @yggdrasil/web test` fails on a message reading "Save", and the a11y sweep on a "Save" button; keepers of work in progress join `useAutosave` (`apps/web/src/autosave.ts`). The one exception: a demo account visiting a demo project annotates in memory only (`annotate/practice.ts`, architecture §4.11).
- **New plaintext server columns must be listed in spec §4.** Otherwise the column holds ciphertext.
- **Telemetry carries allowlisted attributes only** (`docs/architecture.md` §7): spans and metrics through `yggdrasil_processor.telemetry.span` and `ygg_api.telemetry`, never a path, query, header, body, job argument, SQL statement or exception message; no auto-instrumentation libraries, FastAPI's native telemetry stays off.
- **No hand-rolled crypto.** YGG1 is defined in `specs/ygg1/` and implemented once per language (`packages/crypto`, `sdk/python-processor`). `@yggdrasil/crypto/testing` (pre-1.1 objects for regression tests) is never imported by application code (Biome's `noRestrictedImports` refuses it outside test files).
- **Members' small objects are context-bound** (YGG1 1.1, `docs/architecture.md` §4.4): the worker's `sealSmall(projectId, { context, objectId, revision })`, derived keys only, never `sealed`; an `enc_meta` rewrite carries the stored revision + 1.
- **Contracts in `specs/` are the source of truth.** Run `make gen` after changing them; never edit generated files. Validate with `validate()` from `@yggdrasil/specs` (standalone code): never compile schemas at runtime, the CSP forbids `eval`.
- **Alembic history is linear.** Never edit a migration that is already on `main`.
- **Every user-facing string goes through FormatJS catalogs.** Explicit namespaced IDs (`signIn.title`) in `defineMessages`, or `defineMessage<Values>` for messages with arguments; `pnpm --filter @yggdrasil/web messages` rewrites `src/i18n/en.json` (built-in plugins' components included) and lists the IDs `src/i18n/it.json` lacks, and `pnpm test` fails on missing, unused or stale IDs in either catalog, or an Italian message whose arguments or cases differ (glossary in `docs/i18n-glossary.md`). Emails are translated in the module that sends them (`ygg_api.i18n.catalog`), the landing site in `apps/landing/src/i18n.ts` and `src/content/docs/it/`. UI voice is short, literal and technical.
- **Layout is RTL-ready:** logical CSS only (`ms-`, `pe-`, `start-`, `text-start`, `inset-inline-*`); `node scripts/check-rtl.ts` (`make lint`) fails on a physical side unless the line ends with `rtl: physical`.
- **Every page has a guide.** A page registers its tour with `usePageGuide` (`apps/web/src/guides/`; JSON tours in `guides/tours/`, their texts in `guides/messages.ts`). Tours point at `data-guide` anchors, so keep anchors stable; `tours.test.ts` fails on an anchor no source declares or an unknown message ID.
- **Tests use the real compose services.** No SQLite, moto or mocked S3.
- **Unsafe API methods need the web app's `Origin`** (`OriginCheckMiddleware`). Routes take `CurrentAuth` (any session; `Superadmin` for the console).
- **Visitors of demo projects are opt-in per route** (`allowed(…, visitors=True)`, reads only): never the log, members or member-identifying data. Of annotations, only what the project publishes (`annotations.published`: published ones, public tasks', processors' outputs; never drafts), each author a pseudonym, shown as the server's word, not verified against the log (architecture §4.11).
- **Superadmin routes (`/v1/admin/…`, `Superadmin`) answer plaintext metadata only** (spec §4): never a project's ciphertext, reasons included.
- **CI jobs run on `${{ vars.RUNNER || 'ubuntu-latest' }}`** (the repository variable `RUNNER=ygg` selects the self-hosted runners, sandboxed with their own rootless Docker and no `sudo` (`deploy/runners/README.md`); `release.yml` and `ci-arm64.yml` (on GitHub's arm64 machine), run by releases and by hand, stay on GitHub: never register binfmt handlers on the self-hosted machine). **Image stages for the target platform only copy:** programs run in `--platform=$BUILDPLATFORM` stages, so linux/arm64 images build without emulation (`deploy/reproducible.sh` checks every ELF file's architecture).
- **Workflows pin every action by commit SHA** (release in a comment), images by digest, with top-level `permissions: contents: read` (`scripts/check-workflows.ts`, part of `make lint`). **Production secrets are files** (`deploy/secrets/`, `YGG_*_FILE`), never container environment variables.
- **Project routes authorize with `allowed(Permission.X)`** (or `require()`, `ygg_api.projects.authz`), never ad hoc role checks. Record what they change with `audit.append(...)` in the same transaction.
- **Every API operation has a reviewed gate** in `apps/api/tests/test_authz_sweep.py` (`GATES`), and every web route is in `apps/web/e2e/a11y-routes.spec.ts` (`ROUTES`); both tests fail until a new one is listed.

## House style

- **TypeScript:** strict mode, Biome formatting, named exports, no `any`. React components wrap React Aria for interactive controls.
- **Python:** typed for `mypy --strict`, ruff, async database access. Errors are problem+json (raise `ProblemError`). Blocking I/O (boto3) runs in `asyncio.to_thread`. Enqueue jobs with `jobs.defer(session, task, …)` so they commit or roll back with the request.
- **Docs, comments, commits and PRs never cite work packages (WP-xx);** say what the thing is.
- **Commits:** subject `area: summary` (`viewer: …`, `cli: …`), always `git commit -s`. "Signed" means the DCO sign-off, not GPG.
- **Library versions:** check the installed library's types and docs before using an API; versions are recent and APIs change.
