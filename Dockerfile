# syntax=docker/dockerfile:1.7
# TenantOps images. Targets: "web" (Next.js standalone + CLI) and "worker" (jobs + PowerShell).
# Pinned versions are the ones tested in development; see docs/deployment.md for the update procedure.
ARG NODE_IMAGE=node:24.22.3-bookworm-slim

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund

FROM deps AS build
WORKDIR /app
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npx next build && node scripts/build-node.mjs

FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev --no-audit --no-fund --ignore-scripts

# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS web
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0 TENANTOPS_PROCESS=web \
    TENANTOPS_DOCS_DIR=/app/docs TENANTOPS_MIGRATIONS_DIR=/app/migrations
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node migrations ./migrations
COPY --chown=node:node docs ./docs
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]

# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS worker
ARG PWSH_VERSION=7.6.10
ARG PWSH_SHA256=e261cabc91c78a9afe8d1e5f24731ab0d38204735ab2ec94b0af55102652e10d
ARG PNP_VERSION=3.5.0
ARG PNP_SHA256=8cb9c13e5dbbe69573c2d65cbcb05e68d5020902b91692cb735f12dd74a20ce7
ARG EXO_VERSION=3.9.2
ARG EXO_SHA256=3c9d862971e7e620fb3b3b76dcc5bf8949e8e40cf860fa1c3099fbc78669ef93
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl libicu72 libssl3 tzdata \
 && rm -rf /var/lib/apt/lists/*
# PowerShell LTS from the official release tarball, verified by SHA-256.
RUN curl -fsSL -o /tmp/pwsh.tgz "https://github.com/PowerShell/PowerShell/releases/download/v${PWSH_VERSION}/powershell-${PWSH_VERSION}-linux-x64.tar.gz" \
 && echo "${PWSH_SHA256}  /tmp/pwsh.tgz" | sha256sum -c - \
 && mkdir -p /opt/microsoft/powershell/7 && tar -xzf /tmp/pwsh.tgz -C /opt/microsoft/powershell/7 \
 && chmod +x /opt/microsoft/powershell/7/pwsh && ln -s /opt/microsoft/powershell/7/pwsh /usr/local/bin/pwsh && rm /tmp/pwsh.tgz
# Pinned stable modules (no nightly/preview), verified by SHA-256. No runtime module installation.
RUN set -e; mkdir -p /usr/local/share/powershell/Modules; \
    fetch() { curl -fsSL -o "/tmp/$1.nupkg" "https://www.powershellgallery.com/api/v2/package/$1/$2"; echo "$3  /tmp/$1.nupkg" | sha256sum -c -; \
      pwsh -NoProfile -NonInteractive -Command "Expand-Archive -LiteralPath /tmp/$1.nupkg -DestinationPath /usr/local/share/powershell/Modules/$1/$2"; \
      rm -rf "/usr/local/share/powershell/Modules/$1/$2/_rels" "/usr/local/share/powershell/Modules/$1/$2/package" "/usr/local/share/powershell/Modules/$1/$2/[Content_Types].xml" "/tmp/$1.nupkg"; }; \
    fetch PnP.PowerShell "${PNP_VERSION}" "${PNP_SHA256}"; \
    fetch ExchangeOnlineManagement "${EXO_VERSION}" "${EXO_SHA256}"
WORKDIR /app
ENV NODE_ENV=production TENANTOPS_PROCESS=worker PWSH_PATH=/usr/local/bin/pwsh PS_SCRIPT_ROOT=/app/scripts/powershell \
    POWERSHELL_TELEMETRY_OPTOUT=1 POWERSHELL_UPDATECHECK=Off PNPPOWERSHELL_UPDATECHECK=Off PNPPOWERSHELL_DISABLETELEMETRY=true \
    TENANTOPS_MIGRATIONS_DIR=/app/migrations WORKER_HEARTBEAT_FILE=/tmp/tenantops-worker-heartbeat
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node migrations ./migrations
# Only the versioned script catalog is shipped; tests are excluded.
COPY --chown=root:root scripts/powershell/lib ./scripts/powershell/lib
COPY --chown=root:root scripts/powershell/*.ps1 ./scripts/powershell/
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD ["node", "dist/worker-health.mjs"]
STOPSIGNAL SIGTERM
CMD ["node", "dist/worker.mjs"]
