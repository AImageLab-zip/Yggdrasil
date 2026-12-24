# Single entry point for development tasks. `make help` lists the targets.
SHELL := /bin/bash
COMPOSE := docker compose -f deploy/compose.dev.yml

.PHONY: help setup dev-up dev-down test-s3 test-garage dev-api dev-web migrate worker seed export-worker gen lint typecheck test check fmt e2e images smoke

help: ## List targets
	@grep -E '^[a-z0-9-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-10s %s\n", $$1, $$2}'

setup: ## Install JS and Python dependencies
	pnpm install
	uv sync --all-packages

dev-up: ## Start Postgres, RustFS and Mailpit, migrate, create and configure the bucket
	$(COMPOSE) up -d --wait
	uv run ygg-admin migrate
	uv run ygg-admin storage-bootstrap

dev-down: ## Stop the dev services (data volumes are kept)
	$(COMPOSE) --profile s3-compat --profile garage down

# The API's tests against another S3 implementation: SeaweedFS from compose.dev.yml
# (profile s3-compat), with its dev-only key from deploy/seaweedfs/s3.json.
S3_COMPAT_ENV := YGG_S3_ENDPOINT_URL=http://127.0.0.1:8333 YGG_S3_REGION=us-east-1 \
	YGG_S3_BUCKET=ygg-s3compat YGG_S3_ACCESS_KEY_ID=ygg-dev-s3compat \
	YGG_S3_SECRET_ACCESS_KEY=ygg-dev-s3compat-secret-not-for-production
test-s3: ## Run the API's tests against SeaweedFS instead of RustFS (after dev-up)
	$(COMPOSE) --profile s3-compat up -d --wait seaweedfs
	deploy/seaweedfs/init.sh
	$(S3_COMPAT_ENV) uv run pytest apps/api/tests $(PYTEST_ARGS)

# The API's tests against Garage, still supported (deploy/compose.garage.yml): the development
# Garage from compose.dev.yml (profile garage), with the settings in deploy/garage/dev.env;
# test_garage.py provisions through its admin API as the production `migrate` does.
test-garage: ## Run the API's tests against Garage instead of RustFS (after dev-up)
	$(COMPOSE) --profile garage up -d --wait garage
	deploy/garage/init.sh
	set -a && . deploy/garage/dev.env && set +a && uv run pytest apps/api/tests $(PYTEST_ARGS)

dev-api: ## Run the API with auto-reload on 127.0.0.1:8000
	uv run uvicorn ygg_api.app:create_app --factory --reload --host 127.0.0.1 --port 8000 \
		--proxy-headers --forwarded-allow-ips 127.0.0.1

migrate: ## Upgrade the database to the latest migration
	uv run ygg-admin migrate

worker: ## Run the background-job worker
	uv run ygg-worker

export-worker: ## Run the bundled export worker (the dev `export-worker` service) against YGG_EXPORT_WORKER_URL (default the API on :8000); keys in .seed/export-worker
	mkdir -p .seed/export-worker
	set -a && . deploy/dev.env && set +a && uv run ygg-export-worker bundled \
		--url "$${YGG_EXPORT_WORKER_URL:-http://127.0.0.1:8000}" --state-dir .seed/export-worker

seed: ## Create the encrypted demo project with synthetic data (after dev-up; idempotent)
	node scripts/seed.ts

dev-web: ## Run the web app on 127.0.0.1:5173 (proxies /v1 to the API)
	pnpm --filter @yggdrasil/web dev

gen: ## Regenerate code, YGG1 and volume geometry test vectors, de-identification rules, the guided assistant's tools and knowledge, the OpenAPI client types and the en catalog (output is committed)
	pnpm --filter @yggdrasil/specs gen
	pnpm --filter @yggdrasil/crypto gen
	pnpm --filter @yggdrasil/cornerstone gen
	pnpm --filter @yggdrasil/deid gen
	pnpm --filter @yggdrasil/web guide
	pnpm --filter @yggdrasil/api gen
	pnpm --filter @yggdrasil/web messages

lint: ## Lint and check formatting (JS/TS/JSON and Python), the workflows' pinning and permissions, and logical CSS (RTL)
	pnpm lint
	node scripts/check-workflows.ts
	node scripts/check-rtl.ts
	uv run ruff check
	uv run ruff format --check

typecheck: ## Type-check TypeScript and Python
	pnpm typecheck
	uv run mypy

test: ## Run all test suites (Python tests need `make dev-up`)
	pnpm test
	uv run pytest

check: lint typecheck test ## Everything a PR must pass

e2e: ## Run the Playwright suite (needs `make dev-up`; starts its own API, worker and web server on a clean ygg_e2e unless YGG_E2E_KEEP=1)
	pnpm --filter @yggdrasil/web e2e

fmt: ## Apply formatters and safe lint fixes
	pnpm fmt
	uv run ruff check --fix
	uv run ruff format

# Production images (deploy/docker), tagged as deploy/compose.yml expects by default. The version
# is the nearest tag; the commit and its time make the web build reproducible.
YGG_VERSION ?= $(shell git describe --first-parent --tags --always --dirty 2>/dev/null | sed 's/^v//')
images: ## Build the production images yggdrasil-api:local, yggdrasil-web:local and yggdrasil-export-worker:local
	docker build -f deploy/docker/api.Dockerfile --build-arg YGG_VERSION=$(YGG_VERSION) -t yggdrasil-api:local .
	docker build -f deploy/docker/export-worker.Dockerfile -t yggdrasil-export-worker:local .
	docker build -f deploy/docker/web.Dockerfile --build-arg YGG_VERSION=$(YGG_VERSION) \
		--build-arg YGG_COMMIT=$$(git rev-parse HEAD) --build-arg SOURCE_DATE_EPOCH=$$(git log -1 --format=%ct) \
		--build-arg YGG_SITE_URL=$${YGG_SITE_URL:-} --build-arg YGG_APP_URL=$${YGG_APP_URL:-} \
		-t yggdrasil-web:local .

smoke: ## Start the production stack with self-signed TLS and run its smoke suite (apps/web/e2e-prod)
	deploy/smoke.sh
