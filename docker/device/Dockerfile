#
# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

# Public multi-architecture device image used by release pipelines.

ARG DEVICE_BASE_IMAGE=ubuntu:26.04

# ---------------------------------------------------------------------------
# Builder stage: compile the Rust wegent-executor binary.
# The runtime image provides claude via npm (@anthropic-ai/claude-code).
# Uses the same base image as runtime to ensure glibc compatibility.
# ---------------------------------------------------------------------------
FROM ${DEVICE_BASE_IMAGE} AS builder
ARG TARGETPLATFORM
ARG DEVICE_IMAGE_PLATFORM=${TARGETPLATFORM}
ARG APP_VERSION=dev
ARG DEVICE_APT_MIRROR=
ARG DEVICE_APT_PORTS_MIRROR=${DEVICE_APT_MIRROR}
ARG RUSTUP_INIT_URL=https://sh.rustup.rs
ARG RUSTUP_DIST_SERVER=
ARG RUSTUP_UPDATE_ROOT=
ARG CARGO_REGISTRIES_CRATES_IO_INDEX=
ARG CARGO_HTTPS_PROXY=

ENV DEBIAN_FRONTEND=noninteractive

RUN if [ -n "$DEVICE_APT_MIRROR" ]; then \
        for sources_file in \
          /etc/apt/sources.list \
          /etc/apt/sources.list.d/ubuntu.sources; do \
            if [ -f "$sources_file" ]; then \
              sed -i \
                -e "s|http://archive.ubuntu.com/ubuntu|$DEVICE_APT_MIRROR|g" \
                -e "s|http://security.ubuntu.com/ubuntu|$DEVICE_APT_MIRROR|g" \
                -e "s|http://ports.ubuntu.com/ubuntu-ports|$DEVICE_APT_PORTS_MIRROR|g" \
                "$sources_file"; \
            fi; \
        done; \
    fi \
    && apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    ca-certificates \
    curl \
    libssl-dev \
    pkg-config \
    && rm -rf /var/lib/apt/lists/*

COPY .github/ci/rust-toolchain /tmp/rust-toolchain

RUN if [ -n "$RUSTUP_DIST_SERVER" ]; then export RUSTUP_DIST_SERVER; fi; \
    if [ -n "$RUSTUP_UPDATE_ROOT" ]; then export RUSTUP_UPDATE_ROOT; fi; \
    curl --proto '=https' --tlsv1.2 -fsS --retry 3 --connect-timeout 10 --max-time 60 \
        -o /tmp/wegent-rustup-init.sh "$RUSTUP_INIT_URL" \
    && sh /tmp/wegent-rustup-init.sh -y --profile minimal --default-toolchain "$(cat /tmp/rust-toolchain)" \
    && rm -f /tmp/wegent-rustup-init.sh \
    && /root/.cargo/bin/cargo --version

ENV PATH=/root/.cargo/bin:${PATH}

WORKDIR /build/executor
COPY executor/Cargo.toml executor/Cargo.lock ./
COPY executor/crates ./crates
COPY shared/rust /build/shared/rust
COPY executor/vendor ./vendor
COPY executor/src ./src
COPY sdk/plugin-auth /build/sdk/plugin-auth
COPY sdk/plugin-creator /build/sdk/plugin-creator
COPY shared/assets /build/shared/assets
COPY shared/protocol /build/shared/protocol
COPY shared/data/collaboration-templates.json /build/shared/data/collaboration-templates.json
COPY shared/data/collaboration-templates.en.json /build/shared/data/collaboration-templates.en.json
RUN if [ -n "$CARGO_REGISTRIES_CRATES_IO_INDEX" ]; then \
        export CARGO_REGISTRIES_CRATES_IO_INDEX; \
    fi; \
    if [ -n "$CARGO_HTTPS_PROXY" ]; then \
        export HTTPS_PROXY="$CARGO_HTTPS_PROXY"; \
        export https_proxy="$CARGO_HTTPS_PROXY"; \
    fi; \
    APP_VERSION="${APP_VERSION}" cargo build --release --locked

# ---------------------------------------------------------------------------
# Runtime stage: the actual device image.
# ---------------------------------------------------------------------------
FROM ${DEVICE_BASE_IMAGE} AS node-runtime
ARG TARGETPLATFORM
ARG DEVICE_IMAGE_PLATFORM=${TARGETPLATFORM}
ARG APP_VERSION=dev
ARG VCS_REF=unknown
ARG DEVICE_APT_MIRROR=
ARG DEVICE_APT_PORTS_MIRROR=${DEVICE_APT_MIRROR}
ARG NODE_VERSION=22.23.4
ARG NODE_DIST_MIRROR=https://nodejs.org/dist
ARG NPM_REGISTRY=https://registry.npmjs.org
ARG GH_VERSION=2.100.0
ARG GLAB_VERSION=1.116.0
ARG CODE_SERVER_VERSION=4.121.0
ARG CODE_SERVER_REPOSITORY_RAW=https://raw.githubusercontent.com/coder/code-server
ARG CODE_SERVER_HTTPS_PROXY=

ENV DEBIAN_FRONTEND=noninteractive
ENV WEGENT_EXECUTOR_VERSION=${APP_VERSION}
ENV TZ=Asia/Shanghai

LABEL org.opencontainers.image.version=${APP_VERSION} \
      org.opencontainers.image.revision=${VCS_REF}

# Install base tools, Python, and Node.js 22.
RUN if [ -n "$DEVICE_APT_MIRROR" ]; then \
        for sources_file in \
          /etc/apt/sources.list \
          /etc/apt/sources.list.d/ubuntu.sources; do \
            if [ -f "$sources_file" ]; then \
              sed -i \
                -e "s|http://archive.ubuntu.com/ubuntu|$DEVICE_APT_MIRROR|g" \
                -e "s|http://security.ubuntu.com/ubuntu|$DEVICE_APT_MIRROR|g" \
                -e "s|http://ports.ubuntu.com/ubuntu-ports|$DEVICE_APT_PORTS_MIRROR|g" \
                "$sources_file"; \
            fi; \
        done; \
    fi \
    && apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    file \
    git \
    openssh-client \
    python3 \
    python3-pip \
    tzdata \
    util-linux \
    xz-utils \
    && case "$DEVICE_IMAGE_PLATFORM" in \
        linux/amd64) node_arch=x64 ;; \
        linux/arm64) node_arch=arm64 ;; \
        *) echo "Unsupported DEVICE_IMAGE_PLATFORM=$DEVICE_IMAGE_PLATFORM" >&2; exit 1 ;; \
    esac \
    && curl -fsSL \
      "${NODE_DIST_MIRROR%/}/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz" \
      | tar -xJ --strip-components=1 -C /usr/local \
    && ln -sf /usr/bin/python3 /usr/bin/python \
    && ln -snf /usr/share/zoneinfo/$TZ /etc/localtime \
    && echo "$TZ" > /etc/timezone \
    && rm -rf /var/lib/apt/lists/*

# Build the same locked DSH runtime shipped by Wework, outside the final image.
FROM node-runtime AS connection-runtime-builder
RUN apt-get update && apt-get install -y --no-install-recommends build-essential pkg-config \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g --registry "$NPM_REGISTRY" pnpm@11.7.0
WORKDIR /build/wework
RUN npm install --prefix /build --ignore-scripts --no-save --registry "$NPM_REGISTRY" \
    tar@7.5.20 esbuild@0.28.1 @noble/hashes@2.0.1 @jitl/quickjs-singlefile-browser-release-sync@0.32.0 quickjs-emscripten-core@0.32.0
COPY wework/harness-runtime ./harness-runtime
COPY wework/scripts/prepare-harness-runtime.mjs wework/scripts/child-process-command.mjs ./scripts/
COPY wework/scripts/lib ./scripts/lib
ENV WEWORK_HARNESS_RUNTIME_CACHE_ROOT=/build/runtime-cache
RUN npm_config_registry="$NPM_REGISTRY" node scripts/prepare-harness-runtime.mjs --materialize
COPY wework/scripts/package-connection-runtime.mjs ./scripts/
COPY wework/dsh ./dsh
COPY wework/collectors ./collectors
COPY packages/collaboration/src /build/packages/collaboration/src
COPY packages/smart-app-sdk/integration.js /build/packages/smart-app-sdk/integration.js
RUN node scripts/package-connection-runtime.mjs --shell-only \
      /build/runtime-cache/harness-runtime-dev /usr/local/bin/node /opt/wegent/connection-runtime

FROM scratch AS connection-runtime-export
COPY --from=connection-runtime-builder /opt/wegent/connection-runtime /connection-runtime

# Extract the platform-matched DingTalk Workspace CLI (dws) outside the final image.
FROM node-runtime AS dws-builder
WORKDIR /build/dws
COPY wework/package.json /tmp/wework-package.json
COPY wework/scripts/prepare-dws-binary.mjs ./scripts/prepare-dws-binary.mjs
RUN set -e; \
    case "$DEVICE_IMAGE_PLATFORM" in \
        linux/amd64) dws_target=x86_64-unknown-linux-gnu ;; \
        linux/arm64) dws_target=aarch64-unknown-linux-gnu ;; \
        *) echo "Unsupported DEVICE_IMAGE_PLATFORM=$DEVICE_IMAGE_PLATFORM" >&2; exit 1 ;; \
    esac; \
    dws_version="$(node -p "require('/tmp/wework-package.json').devDependencies['dingtalk-workspace-cli']")"; \
    jszip_version="$(node -p "require('/tmp/wework-package.json').dependencies['jszip']")"; \
    test -n "$dws_version" && test -n "$jszip_version"; \
    npm install --prefix /build/dws --no-save --ignore-scripts --no-audit --no-fund --no-package-lock \
      --registry "$NPM_REGISTRY" \
      "dingtalk-workspace-cli@${dws_version}" "jszip@${jszip_version}"; \
    rm -f /tmp/wework-package.json; \
    WEWORK_DWS_TARGET="$dws_target" node ./scripts/prepare-dws-binary.mjs; \
    install -d /opt/wegent; \
    install -m 0755 "./resources/binaries/dws-${dws_target}" /opt/wegent/dws

FROM node-runtime AS device-runtime

# Use the same Codex release as the desktop bundle.
COPY wework/codex-binaries.lock.json /tmp/wegent-codex-binaries.lock.json
RUN codex_version="$(node -p 'require("/tmp/wegent-codex-binaries.lock.json").codexVersion')" \
    && npm install -g --registry "$NPM_REGISTRY" \
      @anthropic-ai/claude-code@2.1.310 "@openai/codex@$codex_version" \
    && test "$(codex --version)" = "codex-cli $codex_version" \
    && rm /tmp/wegent-codex-binaries.lock.json \
    && npm cache clean --force

# Install the GitHub (gh) and GitLab (glab) CLIs used by git hosting features.
RUN case "$DEVICE_IMAGE_PLATFORM" in \
        linux/amd64) cli_arch=amd64 ;; \
        linux/arm64) cli_arch=arm64 ;; \
        *) echo "Unsupported DEVICE_IMAGE_PLATFORM=$DEVICE_IMAGE_PLATFORM" >&2; exit 1 ;; \
    esac \
    && curl -fsSL --retry 5 --retry-all-errors \
      "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${cli_arch}.tar.gz" \
      | tar -xz -C /tmp \
    && install -m 0755 "/tmp/gh_${GH_VERSION}_linux_${cli_arch}/bin/gh" /usr/local/bin/gh \
    && rm -rf "/tmp/gh_${GH_VERSION}_linux_${cli_arch}" \
    && curl -fsSL --retry 5 --retry-all-errors \
      "https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB_VERSION}/downloads/glab_${GLAB_VERSION}_linux_${cli_arch}.tar.gz" \
      | tar -xz -C /tmp bin/glab \
    && install -m 0755 /tmp/bin/glab /usr/local/bin/glab \
    && rm -rf /tmp/bin \
    && gh --version && glab --version

# Follow code-server's official install.sh flow, pinned to the selected release.
# Standalone mode avoids distro services and native npm compilation in the image.
RUN if [ -n "$CODE_SERVER_HTTPS_PROXY" ]; then \
      export HTTPS_PROXY="$CODE_SERVER_HTTPS_PROXY"; \
      export https_proxy="$CODE_SERVER_HTTPS_PROXY"; \
    fi \
    && curl -fsSL --retry 5 --retry-all-errors \
      "${CODE_SERVER_REPOSITORY_RAW%/}/v${CODE_SERVER_VERSION}/install.sh" \
      -o /tmp/install-code-server.sh \
    && sh /tmp/install-code-server.sh \
      --method=standalone \
      --prefix=/usr/local \
      --version="${CODE_SERVER_VERSION}" \
    && rm -f /tmp/install-code-server.sh \
    && installed_code_server_version="$(code-server --version | tail -n 1 | awk '{print $1}')" \
    && test "$installed_code_server_version" = "$CODE_SERVER_VERSION" \
    && rm -rf /root/.config/code-server

RUN set -e; \
    rootfs_arch="$(dpkg --print-architecture)"; \
    case "$DEVICE_IMAGE_PLATFORM" in \
        linux/amd64) test "$rootfs_arch" = "amd64" ;; \
        linux/arm64) test "$rootfs_arch" = "arm64" ;; \
        *) echo "Unsupported DEVICE_IMAGE_PLATFORM=$DEVICE_IMAGE_PLATFORM" >&2; exit 1 ;; \
    esac \
    || { echo "Base image architecture $rootfs_arch does not match DEVICE_IMAGE_PLATFORM=$DEVICE_IMAGE_PLATFORM" >&2; exit 1; }

# code-server references VS Code's optional vsda browser assets, but
# the packaged OSS build does not include them. Provide a no-op implementation
# so those optional static requests return 200 instead of noisy 404s.
RUN set -e; \
    vsda_root="/usr/local/lib/code-server-${CODE_SERVER_VERSION}/lib/vscode/node_modules/vsda"; \
    vsda_dir="$vsda_root/rust/web"; \
    mkdir -p "$vsda_dir"; \
    printf '%s\n' \
        '{"name":"vsda","version":"0.0.0","main":"index.js"}' \
        >"$vsda_root/package.json"; \
    printf '%s\n' \
        'class signer {' \
        '  sign(value) { return value; }' \
        '}' \
        'class validator {' \
        '  createNewMessage(value) { return value; }' \
        '  validate() { return "ok"; }' \
        '  free() {}' \
        '}' \
        'module.exports = { signer, validator };' \
        >"$vsda_root/index.js"; \
    printf '%s\n' \
        '(function (root) {' \
        '  var api = {' \
        '    default: async function () {},' \
        '    sign: function (value) { return value; },' \
        '    validator: class {' \
        '      createNewMessage(value) { return value; }' \
        '      validate() { return "ok"; }' \
        '      free() {}' \
        '    }' \
        '  };' \
        '  root.vsda_web = api;' \
        '  if (typeof define === "function") {' \
        '    define(function () { return api; });' \
        '  }' \
        '})(globalThis);' \
        >"$vsda_dir/vsda.js"; \
    : >"$vsda_dir/vsda_bg.wasm"

# Create the runtime user used by cloud and local device containers.
RUN groupadd -r wegent \
    && useradd -r -g wegent -m -d /home/wegent -s /bin/bash wegent \
    && echo "wegent:wegent" | chpasswd

WORKDIR /app

COPY --from=connection-runtime-builder /opt/wegent/connection-runtime /opt/wegent/connection-runtime
COPY --from=dws-builder --chown=wegent:wegent /opt/wegent/dws /opt/wegent/dws
RUN ln -s /opt/wegent/connection-runtime /app/connection-runtime \
    && ln -s /opt/wegent/dws /app/dws

# Keep both paths available:
# - /app/executor is the executor-manager entrypoint-compatible path.
# - ~/.wecode/wegent-executor/bin/wegent-executor is the local device install path.
COPY --from=builder --chown=wegent:wegent /build/executor/target/release/wegent-executor /app/executor
RUN set -e; \
    executor_type="$(file /app/executor)"; \
    dws_type="$(file /opt/wegent/dws)"; \
    case "$DEVICE_IMAGE_PLATFORM" in \
        linux/amd64) \
            echo "$executor_type" | grep -q "ELF 64-bit.*x86-64" \
            && echo "$dws_type" | grep -q "ELF 64-bit.*x86-64" \
            ;; \
        linux/arm64) \
            echo "$executor_type" | grep -Eq "ELF 64-bit.*(ARM aarch64|aarch64)" \
            && echo "$dws_type" | grep -Eq "ELF 64-bit.*(ARM aarch64|aarch64)" \
            ;; \
        *) echo "Unsupported DEVICE_IMAGE_PLATFORM=$DEVICE_IMAGE_PLATFORM" >&2; exit 1 ;; \
    esac \
    || { echo "$executor_type" >&2; echo "$dws_type" >&2; echo "Built executor or dws binary does not match DEVICE_IMAGE_PLATFORM=$DEVICE_IMAGE_PLATFORM" >&2; exit 1; } \
    && mkdir -p \
        /home/wegent/.wecode/wegent-executor/bin \
        /home/wegent/.wegent/workspace \
    && cp /app/executor /home/wegent/.wecode/wegent-executor/bin/wegent-executor \
    && chmod 0755 /app/executor /opt/wegent/dws /home/wegent/.wecode/wegent-executor/bin/wegent-executor \
    && ln -sf /home/wegent/.wecode/wegent-executor/bin/wegent-executor /usr/local/bin/wegent-executor \
    && ln -sf /opt/wegent/dws /usr/local/bin/dws \
    && ln -s /opt/wegent/connection-runtime /home/wegent/.wecode/wegent-executor/bin/connection-runtime \
    && ln -s /opt/wegent/dws /home/wegent/.wecode/wegent-executor/bin/dws \
    && test "$(/app/executor --version)" = "${APP_VERSION}" \
    && /opt/wegent/dws version --format json | node -e 'const d = JSON.parse(require("node:fs").readFileSync(0, "utf8")); if (typeof d?.version !== "string" || !d.version.length) process.exit(1);' \
    && chown -R wegent:wegent /app /home/wegent /opt/wegent/dws

ENV PATH="/home/wegent/.wegent/workbench/executor/bin:/home/wegent/.wecode/wegent-executor/bin:/home/wegent/.wecode/bin:/home/wegent/.local/bin:${PATH}"
ENV WEGENT_BACKEND_URL=http://localhost:8000
ENV WEGENT_EXECUTOR_HOME=/home/wegent/.wegent/workbench/executor
ENV WEGENT_WORKTREE_PERSISTENT_STORAGE_VERIFIED=true
ENV LOCAL_WORKSPACE_ROOT=/home/wegent/.wegent/workspace
ENV WEGENT_WORKSPACE_ROOTS=/home/wegent
ENV DEVICE_SESSION_GATEWAY_HOST=0.0.0.0
ENV DEVICE_SESSION_GATEWAY_PORT=17888
ENV DEVICE_CODE_SERVER_ENABLED=true
ENV DEVICE_TERMINAL_ENABLED=true

COPY --chmod=0755 docker/device/wegent-device-upgrade.sh /usr/local/bin/wegent-device-upgrade

RUN cat >/usr/local/bin/wegent-device-entrypoint <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

export WEGENT_BACKEND_URL="${WEGENT_BACKEND_URL:-http://localhost:8000}"
export DEVICE_SESSION_GATEWAY_HOST="${DEVICE_SESSION_GATEWAY_HOST:-0.0.0.0}"
export DEVICE_SESSION_GATEWAY_PORT="${DEVICE_SESSION_GATEWAY_PORT:-17888}"
export DEVICE_CODE_SERVER_PORT="${DEVICE_CODE_SERVER_PORT:-18080}"
EXPECTED_EXECUTOR_HOME="/home/wegent/.wegent/workbench/executor"
LEGACY_EXECUTOR_HOME="/home/wegent/.wecode/wegent-executor"
EXPECTED_DATA_ROOT="/home/wegent/.wegent"

normalize_enabled_flag() {
    local name="$1"
    local value="${!name:-true}"
    case "${value,,}" in
        true | 1 | yes | on) printf 'true' ;;
        false | 0 | no | off) printf 'false' ;;
        *)
            echo "$name must be true or false" >&2
            return 1
            ;;
    esac
}

DEVICE_SESSION_GATEWAY_ENABLED="$(normalize_enabled_flag DEVICE_SESSION_GATEWAY_ENABLED)"
DEVICE_CODE_SERVER_ENABLED="$(normalize_enabled_flag DEVICE_CODE_SERVER_ENABLED)"
DEVICE_TERMINAL_ENABLED="$(normalize_enabled_flag DEVICE_TERMINAL_ENABLED)"
export DEVICE_SESSION_GATEWAY_ENABLED DEVICE_CODE_SERVER_ENABLED DEVICE_TERMINAL_ENABLED

if [[ "$WEGENT_EXECUTOR_HOME" != /* ]]; then
    echo "WEGENT_EXECUTOR_HOME must be an absolute path" >&2
    exit 1
fi
# Use the same override precedence as the Executor workspace resolver.
LOCAL_WORKSPACE_ROOT="${WORKSPACE_ROOT:-${WEGENT_WORKSPACE_ROOT:-${LOCAL_WORKSPACE_ROOT}}}"
export LOCAL_WORKSPACE_ROOT
if [[ "$LOCAL_WORKSPACE_ROOT" != /* ]]; then
    echo "LOCAL_WORKSPACE_ROOT must be an absolute path" >&2
    exit 1
fi
WEGENT_EXECUTOR_HOME="$(realpath -ms -- "$WEGENT_EXECUTOR_HOME")"
LOCAL_WORKSPACE_ROOT="$(realpath -m -- "$LOCAL_WORKSPACE_ROOT")"
if [ "$WEGENT_EXECUTOR_HOME" != "$EXPECTED_EXECUTOR_HOME" ] && [ "$WEGENT_EXECUTOR_HOME" != "$LEGACY_EXECUTOR_HOME" ]; then
    echo "WEGENT_EXECUTOR_HOME must remain at the stable mount path $EXPECTED_EXECUTOR_HOME" >&2
    exit 1
fi
# Links to the legacy home must retain their original mounted volume.
if [ "$WEGENT_EXECUTOR_HOME" = "$EXPECTED_EXECUTOR_HOME" ] && [ -L "$EXPECTED_EXECUTOR_HOME" ]; then
    if [ "$(realpath -m -- "$EXPECTED_EXECUTOR_HOME")" = "$LEGACY_EXECUTOR_HOME" ] && ! mountpoint -q "$LEGACY_EXECUTOR_HOME"; then
        echo "Unified Executor Home requires its original legacy volume; refusing to reset identity" >&2
        exit 1
    fi
fi
# Reuse a mounted legacy Executor Home through its canonical path. This keeps
# the persisted identity without making the active Executor Home a symlink.
if [ "$WEGENT_EXECUTOR_HOME" = "$EXPECTED_EXECUTOR_HOME" ] && mountpoint -q "$LEGACY_EXECUTOR_HOME"; then
    if [ -L "$EXPECTED_EXECUTOR_HOME" ]; then
        if [ "$(realpath -m -- "$EXPECTED_EXECUTOR_HOME")" != "$LEGACY_EXECUTOR_HOME" ]; then
            echo "Unified Executor Home points to a different volume" >&2
            exit 1
        fi
    elif [ -e "$EXPECTED_EXECUTOR_HOME" ]; then
        echo "Both legacy and unified Executor Homes exist; refusing to merge identities" >&2
        exit 1
    fi
    WEGENT_EXECUTOR_HOME="$LEGACY_EXECUTOR_HOME"
    export WEGENT_EXECUTOR_HOME
fi
# Keep project state and app-server configuration in the same persisted home.
export CODEX_HOME="${CODEX_HOME:-${WEGENT_CODEX_HOME:-$WEGENT_EXECUTOR_HOME/codex}}"
export WEGENT_CODEX_HOME="${WEGENT_CODEX_HOME:-$CODEX_HOME}"
export ADDITIONAL_CODEX_HOME_LIST="${ADDITIONAL_CODEX_HOME_LIST:-$WEGENT_CODEX_HOME}"
case "$LOCAL_WORKSPACE_ROOT/" in
    "$EXPECTED_DATA_ROOT/workspace/"* | "$WEGENT_EXECUTOR_HOME/workspace/"*) ;;
    *)
        echo "LOCAL_WORKSPACE_ROOT must be inside a persisted workspace" >&2
        exit 1
        ;;
esac
# Repository overrides must not bypass the persistent workspace boundary.
if [ -n "${WEGENT_EXECUTOR_PROJECTS_DIR:-}" ]; then
    if [[ "$WEGENT_EXECUTOR_PROJECTS_DIR" != /* ]]; then
        echo "WEGENT_EXECUTOR_PROJECTS_DIR must be an absolute path" >&2
        exit 1
    fi
    case "$(realpath -m -- "$WEGENT_EXECUTOR_PROJECTS_DIR")/" in
        "$EXPECTED_DATA_ROOT/workspace/"* | "$WEGENT_EXECUTOR_HOME/workspace/"*) ;;
        *) echo "WEGENT_EXECUTOR_PROJECTS_DIR must be inside a persisted workspace" >&2; exit 1 ;;
    esac
fi
DEVICE_LOG_DIR="$WEGENT_EXECUTOR_HOME/logs"
case "${WEGENT_WORKTREE_PERSISTENT_STORAGE_VERIFIED-true}" in
    true)
        storage_roots=("$EXPECTED_DATA_ROOT")
        if [ "$WEGENT_EXECUTOR_HOME" = "$LEGACY_EXECUTOR_HOME" ]; then
            storage_roots+=("$LEGACY_EXECUTOR_HOME")
        fi
        resolved_executor_home="$(realpath -m -- "$WEGENT_EXECUTOR_HOME")"
        for storage_root in "${storage_roots[@]}"; do
            if ! mountpoint -q "$storage_root"; then
                echo "Verified Worktree persistence requires a volume at $storage_root" >&2
                exit 1
            fi
        done
        # Resolve links first, then require a Home volume below container root.
        home_mount="$resolved_executor_home"
        while [ "$home_mount" != / ] && ! mountpoint -q "$home_mount"; do
            home_mount="$(dirname -- "$home_mount")"
        done
        if [ "$home_mount" = / ]; then
            echo "Verified Worktree persistence requires Executor Home inside a mounted storage root" >&2
            exit 1
        fi
        if [ -z "${WEGENT_EXECUTOR_HOME_ID:-}" ]; then
            echo "Verified Worktree persistence requires WEGENT_EXECUTOR_HOME_ID" >&2
            exit 1
        fi
        ;;
    false | "") ;;
    *)
        echo "WEGENT_WORKTREE_PERSISTENT_STORAGE_VERIFIED must be true or false" >&2
        exit 1
        ;;
esac

# A named volume mounted at WEGENT_EXECUTOR_HOME may contain an older binary.
# Refresh only the binary from the current image and preserve the remaining data.
mkdir -p \
    "$EXPECTED_DATA_ROOT" \
    "$WEGENT_EXECUTOR_HOME/bin" \
    "$WEGENT_EXECUTOR_HOME/runtime-work" \
    "$WEGENT_EXECUTOR_HOME/capabilities" \
    "$WEGENT_EXECUTOR_HOME/sessions" \
    "$LOCAL_WORKSPACE_ROOT/projects" \
    "$LOCAL_WORKSPACE_ROOT/chats" \
    "$LOCAL_WORKSPACE_ROOT/worktrees" \
    "$DEVICE_LOG_DIR"

# Hold an exclusive writer lock for the lifetime of this container. This
# prevents two Executors from mutating the same home when the backing
# filesystem provides normal POSIX advisory locking.
exec 9>"$WEGENT_EXECUTOR_HOME/.writer.lock"
if ! flock -n 9; then
    echo "Another Executor is already using WEGENT_EXECUTOR_HOME" >&2
    exit 1
fi

exec 8>"$EXPECTED_DATA_ROOT/.writer.lock"
if ! flock -n 8; then
    echo "Another Executor is already using the Wegent data volume" >&2
    exit 1
fi

# A deployment may pin the volume identity to its logical device ID. Reusing a
# volume belonging to another device is rejected before the Executor starts.
if [ -n "${WEGENT_EXECUTOR_HOME_ID:-}" ]; then
    for _home_id_file in "$WEGENT_EXECUTOR_HOME/.executor-home-id" "$EXPECTED_DATA_ROOT/.executor-home-id"; do
        if [ -f "$_home_id_file" ]; then
            _persisted_home_id="$(cat "$_home_id_file")"
            if [ "$_persisted_home_id" != "$WEGENT_EXECUTOR_HOME_ID" ]; then
                echo "Executor Home identity does not match WEGENT_EXECUTOR_HOME_ID" >&2
                exit 1
            fi
        else
            printf '%s' "$WEGENT_EXECUTOR_HOME_ID" >"$_home_id_file"
        fi
    done
fi

_write_probe="$WEGENT_EXECUTOR_HOME/.write-probe.$$"
printf 'ok' >"$_write_probe"
rm -f "$_write_probe"
if [ -f "$WEGENT_EXECUTOR_HOME/upgrade/selection" ]; then
    /usr/local/bin/wegent-device-upgrade --init
else
    install -m 0755 /app/executor "$WEGENT_EXECUTOR_HOME/bin/wegent-executor"
fi
ln -sfn /opt/wegent/connection-runtime "$WEGENT_EXECUTOR_HOME/bin/connection-runtime"
ln -sfn /opt/wegent/dws "$WEGENT_EXECUTOR_HOME/bin/dws"

pids=()

# Match the local device installer: code-server only listens on loopback and
# leaves remote authentication to the token-gated device session gateway.
if [ "$DEVICE_CODE_SERVER_ENABLED" = "true" ] && [ "$DEVICE_SESSION_GATEWAY_ENABLED" = "true" ]; then
    mkdir -p "$HOME/.config/code-server"
    printf "bind-addr: 127.0.0.1:%s\nauth: none\ncert: false\n" "$DEVICE_CODE_SERVER_PORT" >"$HOME/.config/code-server/config.yaml"
    code-server /home/wegent \
        --bind-addr "127.0.0.1:${DEVICE_CODE_SERVER_PORT}" \
        --auth none \
        --disable-telemetry \
        --disable-update-check \
        >"$DEVICE_LOG_DIR/code-server.log" \
        2>"$DEVICE_LOG_DIR/code-server-error.log" &
    pids+=("$!")
fi

if [ -n "${WEGENT_AUTH_TOKEN:-}" ]; then
    /usr/local/bin/wegent-device-upgrade --launch >"$DEVICE_LOG_DIR/wegent-executor.log" 2>&1 &
    pids+=("$!")
else
    echo "WEGENT_AUTH_TOKEN is not set; skipping wegent-executor startup" >&2
fi

trap 'if [ "${#pids[@]}" -gt 0 ]; then kill "${pids[@]}" 2>/dev/null || true; fi' TERM INT EXIT
if [ "${#pids[@]}" -gt 0 ]; then
    wait -n "${pids[@]}"
else
    tail -f /dev/null
fi
EOF

RUN chmod 0755 /usr/local/bin/wegent-device-entrypoint

USER wegent

EXPOSE 17888 18080

CMD ["wegent-device-entrypoint"]
