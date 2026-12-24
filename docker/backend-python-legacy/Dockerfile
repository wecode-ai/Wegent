# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

FROM ghcr.io/wecode-ai/wegent-base-python3.12@sha256:fcc4c462d318796c76e27e6d6a6798956a9f0c87b12f296cc45b9aa33b493a11 AS base
WORKDIR /app

FROM base AS builtin-plugin-builder
COPY wework/resources/bundled-plugins ./wework/resources/bundled-plugins
COPY wework/dsh ./wework/dsh
COPY wework/scripts/lib ./wework/scripts/lib
COPY wework/electron/src/runtime/component-content-hash-runtime.mjs ./wework/electron/src/runtime/component-content-hash-runtime.mjs
COPY packages/smart-app-sdk ./packages/smart-app-sdk
COPY docs ./docs
COPY scripts/stage-cloud-builtin-plugins.mjs ./scripts/stage-cloud-builtin-plugins.mjs
ARG WEWORK_SOURCE_SHA
ENV WEWORK_SOURCE_SHA=${WEWORK_SOURCE_SHA}
RUN node scripts/stage-cloud-builtin-plugins.mjs

FROM base AS python-shared
COPY shared /app/shared
RUN rm -rf /app/shared/rust

FROM base AS runtime
COPY --from=python-shared /app/shared /app/shared
COPY chat_shell /app/chat_shell
COPY knowledge_engine /app/knowledge_engine

# Install runtime dependencies from the checked-in lockfile.
COPY backend/pyproject.toml backend/uv.lock /app/backend/
RUN cd /app/backend \
    && uv export --frozen --no-dev --no-emit-project --format requirements.txt \
        --output-file /tmp/backend-runtime-requirements.txt --quiet \
    && uv pip install --system --no-cache -r /tmp/backend-runtime-requirements.txt \
    && rm /tmp/backend-runtime-requirements.txt

# Copy application code
COPY backend /app
COPY backend-rs/migrations/reference/versions /backend-rs/migrations/reference/versions
COPY backend-rs/init_data /app/init_data
COPY --from=builtin-plugin-builder /app/backend-rs/init_data/bundled-plugins /app/init_data/bundled-plugins

ARG WEWORK_SOURCE_SHA
LABEL org.opencontainers.image.source="https://github.com/wecode-ai/Wegent" \
      org.opencontainers.image.revision="${WEWORK_SOURCE_SHA}"

ENV PORT=8000 \
    GRACEFUL_SHUTDOWN_TIMEOUT=600 \
    ENVIRONMENT=production \
    LEGACY_API_ONLY=true \
    SCHEDULED_TASKS_ENABLED=false \
    EMBEDDED_CELERY_ENABLED=false \
    DB_INITIALIZATION_OWNER=rust \
    DB_AUTO_MIGRATE=false \
    INIT_DATA_DIR=/app/init_data
EXPOSE ${PORT}

CMD ["sh", "-c", "exec uvicorn app.main:app --host 0.0.0.0 --workers 1 --timeout-keep-alive 2400 --port \"$PORT\" --timeout-graceful-shutdown \"$GRACEFUL_SHUTDOWN_TIMEOUT\""]
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${PORT}/api/ready" || exit 1
