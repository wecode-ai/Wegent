# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

FROM node:22.23.4-slim AS builder
USER node
WORKDIR /home/node
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY build.mjs load.mjs policies.mjs release-policy.mjs ./
RUN npm run build

FROM node:22.23.4-slim AS base
WORKDIR /app
RUN install -d -o node -g node /var/lib/wegent/marketplace
COPY package.json package-lock.json NOTICE.txt library.mjs load.mjs policies.mjs protocol.mjs release-policy.mjs ./
USER node
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8210
EXPOSE 8210
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
    CMD ["node", "-e", "fetch('http://127.0.0.1:8210/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

FROM base AS installer
COPY --from=builder /home/node/node_modules/modern-tar ./node_modules/modern-tar
COPY --from=builder /home/node/catalog.json ./
COPY catalog.mjs personal.mjs ./
COPY directory.mjs import.mjs installer.mjs marketplace.mjs publish-worker.mjs registry.mjs snapshot.mjs ./
COPY directory/activepieces.jsonl directory/personal.json ./directory/
CMD ["node", "installer.mjs"]

FROM base AS runtime
COPY --from=builder /home/node/node_modules ./node_modules
COPY --from=builder /home/node/catalog.json ./
COPY --from=builder /home/node/dist ./dist
COPY catalog.mjs server.mjs transport.mjs worker.mjs ./
CMD ["node", "server.mjs"]
