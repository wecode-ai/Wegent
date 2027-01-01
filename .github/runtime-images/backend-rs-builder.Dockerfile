ARG DEPS_IMAGE=dependency-sources
FROM ubuntu:24.04 AS toolchain
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
COPY .github/ci/rust-toolchain /tmp/rust-toolchain
# Use the signed Ubuntu Azure archive used by the other E2E dependency images.
RUN sed -i -E 's#http://(archive|security)\.ubuntu\.com/ubuntu#http://azure.archive.ubuntu.com/ubuntu#g' \
      /etc/apt/sources.list.d/ubuntu.sources \
    && getent ahostsv4 azure.archive.ubuntu.com \
    && apt-get -o APT::Update::Error-Mode=any update \
    && apt-get install -y --no-install-recommends \
    build-essential ca-certificates cmake curl nasm pkg-config libssl-dev rsync zlib1g-dev \
    && curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
      | sh -s -- -y --profile minimal --default-toolchain "$(cat /tmp/rust-toolchain)" \
    && rm -rf /var/lib/apt/lists/*
ENV PATH=/root/.cargo/bin:${PATH}
# This runtime is for functional E2E. Keep release checks and use less optimization.
# Unoptimized nested async state machines can exhaust the Tokio worker stack.
ENV CARGO_PROFILE_RELEASE_OPT_LEVEL=1
ENV CARGO_PROFILE_RELEASE_STRIP=false
ENV CARGO_PROFILE_RELEASE_BUILD_OVERRIDE_STRIP=false
WORKDIR /workspace/backend-rs

FROM toolchain AS dependency-sources
COPY shared/rust /workspace/shared/rust
COPY shared/assets/calendars /workspace/shared/assets/calendars
COPY shared/assets/codex-models /workspace/shared/assets/codex-models
COPY shared/data/builtin-connector-apps.json /workspace/shared/data/builtin-connector-apps.json
COPY shared/protocol/wework_space_tools_v2.json /workspace/shared/protocol/wework_space_tools_v2.json
COPY shared/data/collaboration-team.sql /workspace/shared/data/collaboration-team.sql
COPY packages/smart-app-sdk/wegent.js /workspace/packages/smart-app-sdk/wegent.js
COPY wework/resources/bundled-plugins/wework-personal/.agents/plugins/marketplace.json /workspace/wework/resources/bundled-plugins/wework-personal/.agents/plugins/marketplace.json
COPY --exclude=be-server/src --exclude=be-server/examples --exclude=be-server/tests \
    --exclude=config --exclude=docs --exclude=init_data --exclude=migrations/reference --exclude=scripts backend-rs/ ./

FROM dependency-sources AS dependencies
# Match the final build: wegent-identity reads this flag at compile time.
ENV WEGENT_DESKTOP_E2E_BUILD=1
RUN mkdir -p be-server/src be-server/examples \
    && printf 'pub fn placeholder() {}\n' > be-server/src/lib.rs \
    && printf 'fn main() {}\n' > be-server/src/main.rs \
    && printf 'fn main() {}\n' > be-server/examples/attachment_s3_e2e.rs \
    && printf 'fn main() {}\n' > be-server/examples/attachment_hosting_e2e.rs \
    && cargo build --release --locked --config 'profile.release.package."*".opt-level=1' --bin wegent-backend-rs \
      --example attachment_s3_e2e --example attachment_hosting_e2e

FROM ${DEPS_IMAGE} AS build
ENV WEGENT_DESKTOP_E2E_BUILD=1
# Preserve mtimes of identical inputs so Cargo can reuse unchanged local crates.
COPY shared/rust /source/shared/rust
COPY shared/assets/calendars /source/shared/assets/calendars
COPY --exclude=config --exclude=docs --exclude=init_data \
    --exclude=migrations/reference --exclude=scripts backend-rs/ /source/backend-rs/
COPY shared/assets/codex-models /source/shared/assets/codex-models
COPY shared/data/builtin-connector-apps.json /source/shared/data/builtin-connector-apps.json
COPY shared/protocol/wework_space_tools_v2.json /source/shared/protocol/wework_space_tools_v2.json
COPY shared/data/collaboration-team.sql /source/shared/data/collaboration-team.sql
COPY packages/smart-app-sdk/wegent.js /workspace/packages/smart-app-sdk/wegent.js
COPY wework/resources/bundled-plugins/wework-personal/.agents/plugins/marketplace.json /source/wework/resources/bundled-plugins/wework-personal/.agents/plugins/marketplace.json
RUN rsync -rlp --checksum --delete --exclude=/target/ /source/backend-rs/ ./ \
    && rsync -rlp --checksum --delete /source/shared/ /workspace/shared/ \
    && rsync -rlp --checksum --delete /source/wework/ /workspace/wework/ \
    && cargo build --release --locked --config 'profile.release.package."*".opt-level=1' \
      --bin wegent-backend-rs \
      --example attachment_s3_e2e --example attachment_hosting_e2e

FROM scratch AS runtime
COPY --from=build /workspace/backend-rs/target/release/wegent-backend-rs /app/wegent-backend-rs
COPY --from=build /workspace/backend-rs/target/release/examples/attachment_s3_e2e /app/attachment-s3-e2e
COPY --from=build /workspace/backend-rs/target/release/examples/attachment_hosting_e2e /app/attachment-hosting-e2e
ENTRYPOINT ["/app/wegent-backend-rs"]
