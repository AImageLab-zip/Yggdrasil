# Contributing to Yggdrasil

Thank you for helping. This file covers the workflow; [docs/architecture.md](docs/architecture.md) holds the technical decisions every change must respect.

## Setup

Prerequisites: Node 26, pnpm 12, [uv](https://docs.astral.sh/uv/), Docker with Compose.

```bash
make setup    # pnpm install + uv sync
make dev-up   # Postgres 17, RustFS (S3) and Mailpit on 127.0.0.1
make check    # what CI runs: lint, type-check, tests
```

`make help` lists every target. Development-only service credentials live in `deploy/dev.env`. `make test-garage` and `make test-s3` run the API's tests on Garage and SeaweedFS.

A development database from before RustFS (October 2026) lists objects the new, empty RustFS lacks, so `make dev-up` stops at `storage-bootstrap`: run `uv run ygg-admin storage-bootstrap --new-bucket` once (then `make seed`), or drop the dev volumes with `docker compose -f deploy/compose.dev.yml down -v`.

## Workflow

- One change is one branch, from `dev`, and one pull request, into `dev`. The branch `v3` is version 3, an unrelated code base: its history is joined to this one so that it and its authors are kept, but no code merges between the two.
- A pull request into `dev` merges (squash) once its light checks pass (sign-off, workflows, secrets, dependencies); run `make check` and the E2E specs it touches first. The whole CI runs on the pull request from `dev` to `main`, which merges only when it is green. Never merge a red build.
- A change people will notice gets a line in [CHANGELOG.md](CHANGELOG.md), under the next version.
- Keep pull requests focused. A change to a decision in `docs/architecture.md` edits it in the same pull request, with the reason.

## Developer Certificate of Origin

Every commit must be signed off, certifying the [Developer Certificate of Origin](https://developercertificate.org/):

```bash
git commit -s -m "auth: add OTP sign-in screen"
```

This appends `Signed-off-by: Your Name <you@example.org>`. CI rejects pull requests with unsigned commits. Merge commits are exempt: they author no change, and the ones GitHub's merge button makes carry no sign-off. In this project "signed" always means this DCO sign-off; GPG signatures are optional. There is no CLA: contributions are licensed under AGPL-3.0-only.

## Code standards

- **TypeScript:** strict mode, Biome formatting and linting (`make fmt`).
- **Python:** typed code checked by `mypy --strict`, formatted and linted with ruff.
- **Tests:** every behaviour change comes with tests. Tests run against the real services from `deploy/compose.dev.yml`, never SQLite or mocked storage.
- **Privacy invariants:** plaintext patient data and private keys never reach the server, and the server stores only the metadata listed in spec §4. See [docs/architecture.md](docs/architecture.md).
- **User-facing text:** short, literal and technical ("Upload 3 series"). All strings go through the i18n message catalogs.
- **Cryptography:** only audited libraries. Nothing hand-rolled.

## Releasing

Maintainers only. The version is in `apps/api/pyproject.toml` (then `uv lock` and `make gen`) and has a section in `CHANGELOG.md`; both go to `main` with the release's pull request from `dev`. Then a tag on `main` publishes it:

```bash
git fetch origin && git tag -a v4.0.0 origin/main -m "Yggdrasil 4.0.0" && git push origin v4.0.0
```

`.github/workflows/release.yml` checks that the tag, the version and the changelog agree, runs the smoke suite on both platforms, publishes the three images signed and with their provenance, and creates the GitHub release. The processor SDK has its own version and tags (`sdk-vX.Y.Z`, `.github/workflows/sdk-release.yml`).

## Reporting security issues

Do not open public issues for vulnerabilities. Follow [SECURITY.md](SECURITY.md).
