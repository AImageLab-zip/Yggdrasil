# syntax=docker/dockerfile:1
#
# The API image: the FastAPI server (`uvicorn`), the job worker (`ygg-worker`) and `ygg-admin`,
# with the public contracts (`specs/`) and the built-in modality descriptors the API reads at run
# time (architecture §3), and PostgreSQL 17's `pg_dump` and `pg_restore` for `ygg-admin backup`
# and `restore` (architecture §17). Build from the repository root:
#
#   docker build -f deploy/docker/api.Dockerfile --build-arg YGG_VERSION=0.1.0 -t yggdrasil-api .
#
# Base images are pinned by digest and the lockfile is used as is (`--locked`), so a rebuild of a
# tagged commit installs the same packages (docs: "Reproducible builds").

ARG PYTHON_IMAGE=python:3.14-slim-trixie@sha256:c3e521df8b2b498a7a682e7e18676771cb80c6b75b8699af886b2d554ce40151
ARG UV_IMAGE=ghcr.io/astral-sh/uv:0.12.7@sha256:95f2aa1fe59274951cfe9b0cbc7972e879ff1004bc8945d130a32eb0dbd85945
# The database image of deploy/compose.yml (keep the two in step): its client programs match the
# server's major version, and it is Debian trixie like PYTHON_IMAGE, so its libraries fit.
ARG POSTGRES_IMAGE=postgres:17-trixie@sha256:d74eeac9a635390a49bc21bd49fccd973de707e2a53a76ac49b552b8712ec46f

# Everything that runs a program runs here, on the build machine's platform; the image's own stage
# below only copies. So an image for another platform (linux/arm64 on an amd64 machine)
# needs no emulation: uv installs the target platform's wheels (`--python-platform`, the same
# glibc baseline either way, so a native and a cross build pick the same files), and bytecode is
# the same on every platform.
FROM --platform=$BUILDPLATFORM ${UV_IMAGE} AS uv

FROM --platform=$BUILDPLATFORM ${PYTHON_IMAGE} AS build
ARG TARGETARCH
COPY --from=uv /uv /usr/local/bin/uv
# With SOURCE_DATE_EPOCH set, Python compiles bytecode with hash-based invalidation instead of
# embedding the sources' modification times, so the .pyc files of a rebuild are the same.
ARG SOURCE_DATE_EPOCH
ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never \
    UV_PROJECT_ENVIRONMENT=/app/.venv
WORKDIR /app
# Dependencies first, in their own layer: they change less often than the code.
COPY pyproject.toml uv.lock ./
COPY apps/api/pyproject.toml apps/api/
COPY sdk/python-processor/pyproject.toml sdk/python-processor/README.md sdk/python-processor/LICENSE sdk/python-processor/
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-dev --package ygg-api --no-install-workspace \
      --python-platform "$(case "$TARGETARCH" in arm64) echo aarch64;; *) echo x86_64;; esac)-manylinux_2_40"
# The workspace packages stay editable installs of /app/apps/api/src and the SDK's src:
# `ygg_api.contracts` finds `specs/` and `plugins/` from its own path in the repository layout.
COPY apps/api/src apps/api/src
COPY sdk/python-processor/src sdk/python-processor/src
# uv records when it built the workspace packages (uv_cache.json, the sources' modification
# times): only uv reads it, and it would make every build differ, so it goes.
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-dev --package ygg-api \
      --python-platform "$(case "$TARGETARCH" in arm64) echo aarch64;; *) echo x86_64;; esac)-manylinux_2_40" \
    && rm /app/.venv/lib/python*/site-packages/*.dist-info/uv_cache.json \
    && sed -i '/\/uv_cache.json,/d' /app/.venv/lib/python*/site-packages/*.dist-info/RECORD
COPY specs specs
COPY plugins/modality-forms/descriptor.json plugins/modality-forms/
COPY plugins/modality-image2d/descriptor.json plugins/modality-image2d/
COPY plugins/modality-slide/descriptor.json plugins/modality-slide/
COPY plugins/modality-ultrasound/descriptor.json plugins/modality-ultrasound/
COPY plugins/modality-mesh/descriptor.json plugins/modality-mesh/
COPY plugins/modality-signal/descriptor.json plugins/modality-signal/
COPY plugins/modality-video/descriptor.json plugins/modality-video/
COPY plugins/modality-volume/descriptor.json plugins/modality-volume/
# Fails the build if the contracts or descriptors are missing or invalid: where the environment
# runs here (the build machine's platform); a cross build copies the same files.
ARG BUILDARCH
RUN if [ "$TARGETARCH" = "$BUILDARCH" ]; then \
      .venv/bin/python -c "from ygg_api import contracts; contracts.validator(contracts.MANIFEST); \
assert contracts.modality_descriptors()"; \
    fi
# Readable by the image's user whatever the build checkout's modes (the deploy checkouts are
# group-only, umask 0007): COPY keeps them, and the user is not the files' owner.
RUN chmod -R a+rX /app

# Only copied from, for the target platform: pg_dump, pg_restore and the libraries they need (by
# soname) that PYTHON_IMAGE lacks (libpq and its Kerberos, LDAP and SASL dependencies), found
# through LD_LIBRARY_PATH in a directory of their own, so they never shadow the Python image's.
FROM ${POSTGRES_IMAGE} AS postgres

FROM ${PYTHON_IMAGE}
ARG YGG_VERSION=0.0.0
# The labels release.yml publishes, from the build arguments, so a rebuild with the release's
# arguments gives the same image configuration.
ARG YGG_COMMIT=unknown
ARG YGG_SOURCE_URL=https://github.com/AImageLab-zip/Yggdrasil
LABEL org.opencontainers.image.title="Yggdrasil API" \
      org.opencontainers.image.source="${YGG_SOURCE_URL}" \
      org.opencontainers.image.revision="${YGG_COMMIT}" \
      org.opencontainers.image.version="${YGG_VERSION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
ENV PATH=/app/.venv/bin:$PATH:/usr/lib/postgresql/17/bin \
    LD_LIBRARY_PATH=/usr/lib/postgresql/17/lib \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    YGG_VERSION=${YGG_VERSION} \
    YGG_COMMIT=${YGG_COMMIT}
COPY --from=postgres /usr/lib/postgresql/17/bin/pg_dump /usr/lib/postgresql/17/bin/pg_restore \
     /usr/lib/postgresql/17/bin/
COPY --from=postgres /usr/lib/*-linux-gnu/libpq.so.5 /usr/lib/*-linux-gnu/libgssapi_krb5.so.2 \
     /usr/lib/*-linux-gnu/libkrb5.so.3 /usr/lib/*-linux-gnu/libk5crypto.so.3 \
     /usr/lib/*-linux-gnu/libkrb5support.so.0 /usr/lib/*-linux-gnu/libcom_err.so.2 \
     /usr/lib/*-linux-gnu/libkeyutils.so.1 /usr/lib/*-linux-gnu/libldap.so.2 \
     /usr/lib/*-linux-gnu/liblber.so.2 /usr/lib/*-linux-gnu/libsasl2.so.2 \
     /usr/lib/postgresql/17/lib/
WORKDIR /app
COPY --from=build /app /app
USER 10001:10001
EXPOSE 8000
# Behind the reverse proxy (deploy/compose.yml), which sets X-Forwarded-For: uvicorn trusts it
# only from YGG_FORWARDED_ALLOW_IPS, so rate limits and sign-in records see the client's address.
CMD ["sh", "-c", "exec uvicorn ygg_api.app:create_app --factory --host 0.0.0.0 --port 8000 --proxy-headers --forwarded-allow-ips \"${YGG_FORWARDED_ALLOW_IPS:-127.0.0.1}\" --workers \"${YGG_API_WORKERS:-2}\" --no-server-header"]
