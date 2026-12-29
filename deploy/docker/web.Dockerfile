# syntax=docker/dockerfile:1
#
# The web image: Caddy serving the static build of the web app (with Subresource Integrity,
# apps/web/scripts/sri.ts, and SHA256SUMS of every file, checked by apps/web/scripts/sums.ts to
# list every script and codec, workers' included) and of the landing site and docs, in front of the API and the S3 host
# (deploy/caddy/Caddyfile). Build from the repository root:
#
#   docker build -f deploy/docker/web.Dockerfile \
#     --build-arg YGG_VERSION=0.1.0 --build-arg YGG_COMMIT="$(git rev-parse HEAD)" \
#     --build-arg SOURCE_DATE_EPOCH="$(git log -1 --format=%ct)" -t yggdrasil-web .
#
# The web app's build depends only on these arguments, so a rebuild of a tagged commit gives the
# same files (compare them with the release's SHA256SUMS). The landing site also bakes in its own
# URL and the app's (YGG_SITE_URL, YGG_APP_URL): an operator who serves it builds this image with
# their own values.

ARG NODE_IMAGE=node:26-trixie-slim@sha256:ec7758ee051e457b468b32bde57b0879010b325bb9862718e9615225ce4aaae1
ARG CADDY_IMAGE=caddy:2.11-alpine@sha256:1a81ac3d1a49b2b385a5bfafb8bd39fb40fa1d717461d825ee0d65df91a6e97b

# The static files are the same on every platform, so they are built on the build machine's
# (no emulation for a linux/arm64 image) and every platform's image serves the same files.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
ARG PNPM_VERSION=12.10.1
RUN npm install --global --no-fund --no-audit "pnpm@${PNPM_VERSION}"
WORKDIR /src
# Dependencies first: `pnpm fetch` needs only the lockfile, so this layer survives code changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
# Patched dependencies (pnpm-workspace.yaml `patchedDependencies`): the lockfile names their hashes.
COPY patches ./patches
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm fetch
COPY . .
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --offline --frozen-lockfile

ARG YGG_VERSION=0.0.0
ARG YGG_COMMIT=unknown
ARG YGG_SOURCE_URL=https://github.com/AImageLab-zip/Yggdrasil
ARG SOURCE_DATE_EPOCH=0
RUN YGG_VERSION="${YGG_VERSION}" YGG_COMMIT="${YGG_COMMIT}" YGG_SOURCE_URL="${YGG_SOURCE_URL}" \
    pnpm --filter @yggdrasil/web build \
    && mv apps/web/dist/.csp-script-hashes apps/web/csp-script-hashes \
    && cd apps/web/dist && find . -type f ! -name SHA256SUMS -print0 | LC_ALL=C sort -z \
       | xargs -0 sha256sum > ../SHA256SUMS \
    && cd .. && node scripts/sums.ts dist SHA256SUMS

ARG YGG_SITE_URL=
ARG YGG_APP_URL=
ARG YGG_STATUS_URL=
ARG YGG_SECURITY_CONTACT=
# The operator named in the legal texts (unset in released images: the texts are not published).
ARG YGG_OPERATOR=
ARG YGG_OPERATOR_ADDRESS=
ARG YGG_OPERATOR_EMAIL=
ARG YGG_OPERATOR_COURTS=
ARG YGG_TERMS_DATE=
# The privacy notice's details (unset in released images: not published); a RUN step sees ARGs
# as environment variables.
ARG YGG_PRIVACY_EU=
ARG YGG_PRIVACY_URL=
ARG YGG_TERMS_URL=
ARG YGG_PRIVACY_DATE=
ARG YGG_PRIVACY_DPO=
ARG YGG_PRIVACY_BASIS_RESEARCH=
ARG YGG_PRIVACY_BASIS_ACCOUNTS=
ARG YGG_PRIVACY_BASIS_REQUESTS=
ARG YGG_PRIVACY_BASIS_SECURITY=
ARG YGG_PRIVACY_ACCOUNT_RETENTION=
ARG YGG_PRIVACY_LOG_RETENTION=
ARG YGG_PRIVACY_BACKUP_RETENTION=
ARG YGG_PRIVACY_HOSTING=
ARG YGG_PRIVACY_EMAIL_PROVIDER=
ARG YGG_PRIVACY_DPO_IT=
ARG YGG_PRIVACY_BASIS_RESEARCH_IT=
ARG YGG_PRIVACY_BASIS_ACCOUNTS_IT=
ARG YGG_PRIVACY_BASIS_REQUESTS_IT=
ARG YGG_PRIVACY_BASIS_SECURITY_IT=
ARG YGG_PRIVACY_ACCOUNT_RETENTION_IT=
ARG YGG_PRIVACY_LOG_RETENTION_IT=
ARG YGG_PRIVACY_BACKUP_RETENTION_IT=
ARG YGG_PRIVACY_HOSTING_IT=
ARG YGG_PRIVACY_EMAIL_PROVIDER_IT=
# The institution the landing page names (unset in released images, as for the API).
ARG YGG_INSTITUTION_NAME=
# "Try the demo" on the landing page (off in released images, as for the API).
ARG YGG_PUBLIC_SIGN_UP=
# What the privacy notice says of accounts and backups (kept in released images, as for the API).
ARG YGG_DEMO_ACCOUNT_RETENTION_DAYS=
ARG YGG_ACCOUNT_RETENTION_DAYS=
ARG YGG_ACCOUNT_RETENTION_APPLY=
ARG YGG_BACKUP_RETENTION_DAYS=
# The AI model provider the privacy notice names (unset in released images: none named).
ARG YGG_LLM_PROVIDER_NAME=
ARG YGG_PRIVACY_ASSISTANT=
ARG YGG_PRIVACY_ASSISTANT_IT=
RUN YGG_SITE_URL="${YGG_SITE_URL}" YGG_APP_URL="${YGG_APP_URL}" YGG_SOURCE_URL="${YGG_SOURCE_URL}" \
    YGG_STATUS_URL="${YGG_STATUS_URL}" YGG_SECURITY_CONTACT="${YGG_SECURITY_CONTACT}" \
    YGG_OPERATOR="${YGG_OPERATOR}" YGG_OPERATOR_ADDRESS="${YGG_OPERATOR_ADDRESS}" \
    YGG_OPERATOR_EMAIL="${YGG_OPERATOR_EMAIL}" YGG_OPERATOR_COURTS="${YGG_OPERATOR_COURTS}" \
    YGG_TERMS_DATE="${YGG_TERMS_DATE}" YGG_INSTITUTION_NAME="${YGG_INSTITUTION_NAME}" \
    YGG_PUBLIC_SIGN_UP="${YGG_PUBLIC_SIGN_UP}" \
    YGG_DEMO_ACCOUNT_RETENTION_DAYS="${YGG_DEMO_ACCOUNT_RETENTION_DAYS}" \
    YGG_ACCOUNT_RETENTION_DAYS="${YGG_ACCOUNT_RETENTION_DAYS}" \
    YGG_ACCOUNT_RETENTION_APPLY="${YGG_ACCOUNT_RETENTION_APPLY}" \
    YGG_LLM_PROVIDER_NAME="${YGG_LLM_PROVIDER_NAME}" \
    YGG_PRIVACY_ASSISTANT="${YGG_PRIVACY_ASSISTANT}" \
    YGG_PRIVACY_ASSISTANT_IT="${YGG_PRIVACY_ASSISTANT_IT}" \
    SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH}" \
    pnpm --filter @yggdrasil/landing build \
    && node apps/landing/scripts/csp-hashes.ts apps/landing/dist > apps/landing/csp-script-hashes
# Readable by the image's user whatever the build checkout's modes (the deploy checkouts are
# group-only, umask 0007): COPY keeps them, and the user is not the files' owner.
RUN chmod -R a+rX apps/web/dist apps/landing/dist apps/web/csp-script-hashes apps/web/SHA256SUMS \
      apps/landing/csp-script-hashes

# The image's own platform: the Caddy binary, and the stage the image is (no RUN there, so an image
# for another platform needs no emulation).
FROM ${CADDY_IMAGE} AS target

# Caddy runs as its own user without capabilities (review finding L17). The base image gives the
# binary the file capability cap_net_bind_service, which a container without capabilities cannot
# execute at all ("Operation not permitted"); compose.yml lets it bind ports 80 and 443 through
# the network namespace's ip_unprivileged_port_start instead. Its state (certificates, the local
# CA) lives in /data and /config, which new volumes copy, owner included, from the image. All of
# it is prepared here, on the build machine's platform, from the same base image, and copied in.
# The account's last password change is the commit's day, not the build's, so a rebuild of the
# same commit gives the same /etc/shadow ("Reproducible builds").
FROM --platform=$BUILDPLATFORM ${CADDY_IMAGE} AS accounts
ARG SOURCE_DATE_EPOCH=0
COPY --from=target /usr/bin/caddy /out/usr/bin/caddy
RUN { setcap -r /out/usr/bin/caddy 2>/dev/null || true; } \
    && test -z "$(getcap /out/usr/bin/caddy)" \
    && addgroup -S -g 10002 caddy \
    && adduser -S -D -H -u 10002 -G caddy -h /data -s /sbin/nologin caddy \
    && sed -i "s/^caddy:!:[0-9]*:/caddy:!:$((SOURCE_DATE_EPOCH / 86400)):/" /etc/shadow \
    && mkdir -p /out/etc \
    && cp -p /etc/passwd /etc/group /etc/shadow /out/etc/ \
    && cp -a /data /config /out/ \
    && chown -R 10002:10002 /out/data /out/config

FROM target
ARG YGG_VERSION=0.0.0
# The labels release.yml publishes, from the build arguments, so a rebuild with the release's
# arguments gives the same image configuration.
ARG YGG_COMMIT=unknown
ARG YGG_SOURCE_URL=https://github.com/AImageLab-zip/Yggdrasil
LABEL org.opencontainers.image.title="Yggdrasil web" \
      org.opencontainers.image.source="${YGG_SOURCE_URL}" \
      org.opencontainers.image.revision="${YGG_COMMIT}" \
      org.opencontainers.image.version="${YGG_VERSION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
COPY --from=build /src/apps/web/dist /srv/app
COPY --from=build /src/apps/web/csp-script-hashes /etc/caddy/app-script-hashes
COPY --from=build /src/apps/web/SHA256SUMS /etc/caddy/app-SHA256SUMS
COPY --from=build /src/apps/landing/dist /srv/site
COPY --from=build /src/apps/landing/csp-script-hashes /etc/caddy/site-script-hashes
COPY --chmod=0644 deploy/caddy/Caddyfile deploy/caddy/site.caddy deploy/caddy/s3.caddy deploy/caddy/trusted-proxies.caddy /etc/caddy/
COPY --chmod=0755 deploy/caddy/entrypoint.sh /usr/local/bin/ygg-caddy
COPY --from=accounts /out/ /
USER 10002:10002
ENTRYPOINT ["ygg-caddy"]
