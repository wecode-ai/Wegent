ARG BASE_IMAGE=ghcr.io/wecode-ai/wegent-base-python3.12:latest
ARG DEPS_IMAGE=builder-sources

FROM ${BASE_IMAGE} AS builder-base

WORKDIR /workspace/src/executor
COPY .github/ci/rust-toolchain /tmp/wegent-rust-toolchain

RUN dnf install -y gcc ca-certificates openssl-devel pkgconf-pkg-config \
    && curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
        | sh -s -- -y --profile minimal --default-toolchain "$(cat /tmp/wegent-rust-toolchain)" \
    && dnf clean all \
    && rm -rf /var/cache/dnf/*

ENV PATH=/root/.cargo/bin:${PATH}
# Retain optimized third-party libraries and release-mode checks in functional E2E.
ENV CARGO_PROFILE_RELEASE_OPT_LEVEL=1

FROM builder-base AS builder-sources

COPY executor/Cargo.toml executor/Cargo.lock ./
COPY --exclude=**/src --exclude=**/tests --exclude=**/examples executor/crates ./crates
COPY --exclude=**/src --exclude=**/tests --exclude=**/examples shared/rust /workspace/src/shared/rust
COPY executor/vendor ./vendor

FROM builder-sources AS builder-deps
# Compile registry dependencies against the workspace manifests. Real local
# sources and their embedded assets are always compiled in the final builder.
# Only the published dependency image needs the placeholder compilation.
RUN for crate in crates/* /workspace/src/shared/rust/*; do \
      if [ -f "$crate/Cargo.toml" ]; then \
        mkdir -p "$crate/src" && printf 'pub fn placeholder() {}\n' > "$crate/src/lib.rs" || exit 1; \
      fi; \
    done \
    && mkdir -p src/bin \
    && printf 'pub fn placeholder() {}\n' > src/lib.rs \
    && printf 'fn main() {}\n' > src/bin/wegent-executor.rs \
    && cargo build --release --locked --bin wegent-executor --config 'profile.release.package."*".opt-level=3'

FROM ${DEPS_IMAGE} AS builder

COPY executor/src ./src
COPY executor/crates ./crates
COPY shared/rust /workspace/src/shared/rust
COPY shared/assets /workspace/src/shared/assets
COPY sdk/plugin-creator /workspace/src/sdk/plugin-creator
COPY sdk/plugin-auth /workspace/src/sdk/plugin-auth
COPY shared/protocol /workspace/src/shared/protocol
COPY shared/data/collaboration-templates.json /workspace/src/shared/data/collaboration-templates.json
COPY packages/collaboration/src/templates/builtins.en.json /workspace/src/packages/collaboration/src/templates/builtins.en.json
# Compile workspace members for functional checks without optimizing each
# change. The release profile and optimized third-party layer stay identical.
RUN find src crates /workspace/src/shared/rust -type f -exec touch {} + \
    && CARGO_PROFILE_RELEASE_OPT_LEVEL=0 cargo build --release --locked --bin wegent-executor \
        --config 'profile.release.package."*".opt-level=3'

# Desktop consumers need only the compiled binary, before the image is exported.
FROM scratch AS executor-binary
COPY --from=builder /workspace/src/executor/target/release/wegent-executor /wegent-executor

FROM ${BASE_IMAGE} AS runtime-base

RUN npm install -g @anthropic-ai/claude-code@2.1.310 @openai/codex@0.155.1 \
    && npm cache clean --force

ENV NODE_PATH=/usr/lib/node_modules
ENV PORT=10001
ENV EXECUTOR_MODE=docker

CMD ["/app/executor"]

# CI publishes the desktop artifact first, then adds the same bytes to the image.
FROM runtime-base AS runtime-from-binary
COPY --link --chmod=0755 --from=executor-binary-context /wegent-executor /app/executor

FROM runtime-base AS runtime
COPY --link --chmod=0755 --from=builder /workspace/src/executor/target/release/wegent-executor /app/executor
