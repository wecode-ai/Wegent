# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

# Build on the runtime distribution so the gateway uses a compatible glibc.
FROM node:22.23.4-slim AS builtin-plugin-builder
WORKDIR /app
COPY wework/resources/bundled-plugins ./wework/resources/bundled-plugins
COPY wework/dsh ./wework/dsh
COPY wework/scripts/lib ./wework/scripts/lib
COPY wework/electron/src/runtime/component-content-hash-runtime.mjs ./wework/electron/src/runtime/component-content-hash-runtime.mjs
COPY packages/smart-app-sdk ./packages/smart-app-sdk
COPY docs ./docs
COPY scripts/stage-cloud-builtin-plugins.mjs ./scripts/stage-cloud-builtin-plugins.mjs
COPY scripts/stage-managed-connection-packages.mjs ./scripts/stage-managed-connection-packages.mjs
ARG WEWORK_SOURCE_SHA
ENV WEWORK_SOURCE_SHA=${WEWORK_SOURCE_SHA}
RUN node scripts/stage-cloud-builtin-plugins.mjs \
    && node scripts/stage-managed-connection-packages.mjs \
        --source wework/dsh \
        --out /app/backend-rs/init_data/managed-connection-packages

FROM ghcr.io/wecode-ai/wegent-base-python3.12:latest AS rust-builder-base
WORKDIR /app/backend-rs

COPY .github/ci/rust-toolchain /tmp/rust-toolchain

# NASM is provided by CRB, which is disabled in the base image.
RUN dnf install -y gcc gcc-c++ make cmake zlib-devel ca-certificates openssl-devel pkgconf-pkg-config \
    && if [ "$(uname -m)" = x86_64 ]; then dnf --enablerepo=crb install -y nasm; fi \
    && curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
        | sh -s -- -y --profile minimal --default-toolchain "$(cat /tmp/rust-toolchain)" \
    && dnf clean all \
    && rm -rf /var/cache/dnf/*
ENV PATH=/root/.cargo/bin:${PATH}

# Cache dependency compilation independently of application source changes.
FROM rust-builder-base AS rust-builder-deps
ARG CARGO_PROFILE_RELEASE_OPT_LEVEL
COPY --exclude=be-server/src --exclude=be-server/examples --exclude=be-server/tests \
    --exclude=config --exclude=docs --exclude=init_data --exclude=migrations/reference --exclude=scripts backend-rs/ ./
COPY shared/rust /app/shared/rust
COPY shared/assets/calendars /app/shared/assets/calendars
COPY shared/data/builtin-connector-apps.json /app/shared/data/builtin-connector-apps.json
COPY shared/protocol/wework_space_tools_v2.json /app/shared/protocol/wework_space_tools_v2.json
COPY shared/data/collaboration-team.sql /app/shared/data/collaboration-team.sql
COPY packages/smart-app-sdk/wegent.js /app/packages/smart-app-sdk/wegent.js
COPY wework/resources/bundled-plugins/wework-personal/.agents/plugins/marketplace.json /app/wework/resources/bundled-plugins/wework-personal/.agents/plugins/marketplace.json
RUN mkdir -p be-server/src \
    && printf 'pub fn placeholder() {}\n' > be-server/src/lib.rs \
    && printf 'fn main() {}\n' > be-server/src/main.rs \
    && cargo build --release --locked --bin wegent-backend-rs

FROM rust-builder-deps AS rust-builder
COPY shared/assets/codex-models /app/shared/assets/codex-models
COPY backend-rs/be-server/src ./be-server/src
RUN find be-server/src -type f -exec touch {} + \
    && if [ -n "${CARGO_PROFILE_RELEASE_OPT_LEVEL:-}" ]; then \
        set -- --config 'profile.release.package.wegent-backend-rs.opt-level=0'; \
    else \
        set --; \
    fi \
    && cargo build --release --locked "$@" --bin wegent-backend-rs

FROM ghcr.io/wecode-ai/wegent-base-python3.12:latest AS runtime

# Set working directory
WORKDIR /app

# Copy local workspace dependencies so backend can resolve them via
# `pyproject.toml` [tool.uv.sources] relative paths from /app/backend:
# - wegent-shared = { path = "../shared" } -> /app/shared
# - wegent-chat-shell = { path = "../chat_shell" } -> /app/chat_shell
# - wegent-knowledge-engine = { path = "../knowledge_engine" } -> /app/knowledge_engine
COPY shared /app/shared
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

COPY --from=rust-builder /app/backend-rs/target/release/wegent-backend-rs /usr/local/bin/wegent-backend-rs
COPY backend-rs/config /app/backend-rs/config
COPY backend-rs/scripts/start-hybrid-backend.sh /app/backend-rs/scripts/start-hybrid-backend.sh
RUN chmod 0755 /usr/local/bin/wegent-backend-rs /app/backend-rs/scripts/start-hybrid-backend.sh \
    && command -v uvicorn >/dev/null \
    && ldd /usr/local/bin/wegent-backend-rs > /tmp/backend-rs-libraries \
    && ! grep -q 'not found' /tmp/backend-rs-libraries \
    && rm /tmp/backend-rs-libraries

# Copy init_data directory with default resources and skills into the image
# This includes:
# - 01-default-resources.yaml: Default Ghost, Model, Shell, Bot, Team resources
# - 02-public-shells.yaml: Public shell configurations
# - skills/: Skill packages (mermaid-diagram, wiki_submit, sandbox)
COPY backend-rs/init_data /app/init_data
COPY --from=builtin-plugin-builder /app/backend-rs/init_data/bundled-plugins /app/init_data/bundled-plugins
COPY --from=builtin-plugin-builder /app/backend-rs/init_data/managed-connection-packages /app/init_data/managed-connection-packages

# Create .env file (if it doesn't exist)
RUN if [ ! -f .env ]; then cp .env.example .env; fi

ENV PORT=8000
# Default: 600 seconds (10 minutes) for long-running streaming requests to complete
ENV GRACEFUL_SHUTDOWN_TIMEOUT=600
ENV WEGENT_PYTHON_BACKEND_DIR=/app \
    WEGENT_PYTHON_RELOAD=false \
    WEGENT_RS_BINARY_PATH=/usr/local/bin/wegent-backend-rs \
    WEGENT_MANAGED_CONNECTION_PACKAGES_DIR=/app/init_data/managed-connection-packages
# Expose port
EXPOSE ${PORT}

# The launcher is PID 1 and owns both child processes and shutdown forwarding.
CMD ["bash", "-c", "WEGENT_PYTHON_UVICORN=\"$(command -v uvicorn)\" exec /app/backend-rs/scripts/start-hybrid-backend.sh --port \"${PORT}\""]

HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${PORT}/api/health" || exit 1
