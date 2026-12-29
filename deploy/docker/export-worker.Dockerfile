# syntax=docker/dockerfile:1
#
# The export worker image (`yggdrasil-export-worker`): the processor SDK with its `export`,
# `parquet`, `formats` and `otel` extras (pyarrow, for Parquet tables; highdicom, numpy, nibabel
# and pydicom, for the standard formats; OpenTelemetry export) and nothing else. It runs as the
# hosting server's export worker (the `export-worker` service of deploy/compose.yml:
# `ygg-export-worker bundled`), or on an institution's machine (`ygg-export-worker run`, the SDK
# README). Build from the repository root:
#
#   docker build -f deploy/docker/export-worker.Dockerfile -t yggdrasil-export-worker .
#
# Non-root (uid 10004), meant for a read-only root filesystem: everything it keeps (its keys and
# trust pins) lives in the state volume at /state, and the `worker` destination writes under a
# directory the operator mounts (--output-dir). Base images are pinned by digest and the lockfile
# is used as is (`--locked`), as for the API image.

ARG PYTHON_IMAGE=python:3.14-slim-trixie@sha256:c3e521df8b2b498a7a682e7e18676771cb80c6b75b8699af886b2d554ce40151
ARG UV_IMAGE=ghcr.io/astral-sh/uv:0.12.7@sha256:95f2aa1fe59274951cfe9b0cbc7972e879ff1004bc8945d130a32eb0dbd85945

# Everything that runs a program runs here, on the build machine's platform; the image's own stage
# below only copies, so an image for another platform needs no emulation (as in
# api.Dockerfile: uv installs the target platform's wheels).
FROM --platform=$BUILDPLATFORM ${UV_IMAGE} AS uv

FROM --platform=$BUILDPLATFORM ${PYTHON_IMAGE} AS build
ARG TARGETARCH
ARG BUILDARCH
COPY --from=uv /uv /usr/local/bin/uv
# With SOURCE_DATE_EPOCH set, Python compiles bytecode with hash-based invalidation instead of
# embedding the sources' modification times, so the .pyc files of a rebuild are the same.
ARG SOURCE_DATE_EPOCH
ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never \
    UV_PROJECT_ENVIRONMENT=/app/.venv
WORKDIR /app
COPY pyproject.toml uv.lock ./
COPY apps/api/pyproject.toml apps/api/
COPY sdk/python-processor/pyproject.toml sdk/python-processor/README.md sdk/python-processor/LICENSE sdk/python-processor/
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-dev --package yggdrasil-processor --extra export --extra parquet --extra formats --extra otel --no-install-workspace \
      --python-platform "$(case "$TARGETARCH" in arm64) echo aarch64;; *) echo x86_64;; esac)-manylinux_2_40"
COPY sdk/python-processor/src sdk/python-processor/src
# A regular install (not editable): the runtime image holds the virtual environment only.
# uv records when it built the workspace packages (uv_cache.json, the sources' modification
# times): only uv reads it, and it would make every build differ, so it goes.
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-dev --package yggdrasil-processor --extra export --extra parquet --extra formats --extra otel --no-editable \
      --python-platform "$(case "$TARGETARCH" in arm64) echo aarch64;; *) echo x86_64;; esac)-manylinux_2_40" \
    && rm /app/.venv/lib/python*/site-packages/*.dist-info/uv_cache.json \
    && sed -i '/\/uv_cache.json,/d' /app/.venv/lib/python*/site-packages/*.dist-info/RECORD \
    && install -d -m 0700 /out/state
# Fails the build unless the worker starts, reads Parquet, has the standard formats' libraries
# and its descriptor: where the
# environment runs here (the build machine's platform); a cross build copies the same files.
RUN if [ "$TARGETARCH" = "$BUILDARCH" ]; then \
      .venv/bin/ygg-export-worker descriptor > /dev/null \
      && .venv/bin/python -c "import pyarrow.parquet" \
      && .venv/bin/python -c "import highdicom, nibabel" \
      && .venv/bin/python -c "import libjpeg, openjpeg, pillow_heif" \
      && .venv/bin/python -c "from yggdrasil_processor.export.bundled import BUNDLED_DESCRIPTOR; \
BUNDLED_DESCRIPTOR.read_bytes()"; \
    fi
# Readable by the image's user whatever the build checkout's modes (the deploy checkouts are
# group-only, umask 0007): COPY keeps them, and the user is not the files' owner.
RUN chmod -R a+rX /app/.venv

FROM ${PYTHON_IMAGE}
ARG YGG_VERSION=0.0.0
# The labels release.yml publishes, from the build arguments, so a rebuild with the release's
# arguments gives the same image configuration.
ARG YGG_COMMIT=unknown
ARG YGG_SOURCE_URL=https://github.com/AImageLab-zip/Yggdrasil
LABEL org.opencontainers.image.title="Yggdrasil export worker" \
      org.opencontainers.image.source="${YGG_SOURCE_URL}" \
      org.opencontainers.image.revision="${YGG_COMMIT}" \
      org.opencontainers.image.version="${YGG_VERSION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
ENV PATH=/app/.venv/bin:$PATH \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    YGG_EXPORT_WORKER_STATE_DIR=/state
COPY --from=build /app/.venv /app/.venv
# The state directory, private to the worker (copying /out keeps its mode).
COPY --from=build --chown=10004:10004 /out/ /
USER 10004:10004
VOLUME ["/state"]
ENTRYPOINT ["ygg-export-worker"]
CMD ["bundled"]
