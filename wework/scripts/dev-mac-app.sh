#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WEWORK_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PROJECT_DIR="$(cd "$WEWORK_DIR/.." && pwd)"
ENV_FILE="$PROJECT_DIR/.env"
ELECTRON_ARGS=()
MANAGED_SOURCE_EXECUTOR="false"
IMPORT_LEGACY_DEVELOPMENT_HISTORY="0"
ISOLATE_WORKBENCH="${WEWORK_DEV_ISOLATE_WORKBENCH:-0}"
MANAGED_DWS_BINARY="false"
MANAGED_HARNESS_RUNTIME="false"
MANAGED_SOURCE_EXECUTOR_BINARY=""
EXECUTOR_BINARY_TEMP=""
WEWORK_APP_WATCH_PID=""
WEWORK_APP_WATCH_READY_FILE=""

# shellcheck source=../../scripts/lib/cargo-cache.sh
source "$PROJECT_DIR/scripts/lib/cargo-cache.sh"
# shellcheck source=lib/wework-mac-env.sh
source "$SCRIPT_DIR/lib/wework-mac-env.sh"

usage() {
  cat <<'EOF'
Usage: bash wework/scripts/dev-mac-app.sh [options] [-- electron-options]

Options:
  --executor-isolation      Use persistent development data (always enabled).
  --isolate-workbench       Isolate workbench/runtime/codex data per worktree
                            for running multiple dev apps concurrently.
  --import-legacy-development-history
                            Copy old development history once; stop old dev apps first.
  -h, --help                Show this help message.

Environment:
  VITE_WEGENT_BACKEND_URL          Backend URL. Defaults to WEWORK_HOST/BACKEND_PORT.
  WEWORK_DEV_ISOLATE_WORKBENCH     Set to 1 to isolate workbench/runtime data per worktree.
  WEWORK_DEV_USER_DATA_DIR         Override within the development app data directory.
  WEWORK_DEV_APP_IDENTIFIER        Override the application identity for this launch.
  WEWORK_DEV_EXECUTOR_PATH         Executor command. Defaults to the compiled worktree binary.
  WEWORK_DEV_CACHE_ROOT            Shared immutable dev cache. Defaults to ~/Library/Caches/wegent.
  WEWORK_DEV_HARNESS_RUNTIME_ROOT  Harness runtime. Defaults to the worktree runtime.
  WEWORK_DEV_COMPONENT_RESOURCES   Component links. Defaults to the worktree dependency cache.
  WEWORK_DEV_CODEX_BINARY          Codex binary. Defaults to the repository-locked binary.
  WEWORK_DEV_DWS_BINARY            DWS binary. Defaults to the repository-prepared binary.
  CARGO_TARGET_DIR                 Cargo cache location; component/worktree subdirectories are added.
  WEGENT_CARGO_TARGET_ROOT         Override the default Cargo cache root.
  WEGENT_DISABLE_SHARED_CARGO_TARGET
                                   Set to 1 to build under the current worktree's target directory.
  WEWORK_DRY_RUN=1                 Print the resolved launch configuration without starting.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --isolate-workbench)
      ISOLATE_WORKBENCH="1"
      shift
      ;;
    --import-legacy-development-history)
      IMPORT_LEGACY_DEVELOPMENT_HISTORY="1"
      shift
      ;;
    --executor-isolation)
      shift
      ;;
    --shared-executor-home|--no-executor-isolation)
      echo "Error: development apps cannot share the release app's Executor Home." >&2
      exit 1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      ELECTRON_ARGS=("$@")
      break
      ;;
    *)
      echo "Error: unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [ "$(uname -s)" != "Darwin" ]; then
  echo "Error: dev-mac-app.sh only supports macOS." >&2
  exit 1
fi

REQUESTED_IMPORT_LEGACY_DEVELOPMENT_HISTORY="$IMPORT_LEGACY_DEVELOPMENT_HISTORY"
REQUESTED_ISOLATE_WORKBENCH="$ISOLATE_WORKBENCH"
if [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi
IMPORT_LEGACY_DEVELOPMENT_HISTORY="$REQUESTED_IMPORT_LEGACY_DEVELOPMENT_HISTORY"
if [ "$REQUESTED_ISOLATE_WORKBENCH" = "1" ] || [ "$REQUESTED_ISOLATE_WORKBENCH" = "true" ]; then
  ISOLATE_WORKBENCH="1"
elif [ "${WEWORK_DEV_ISOLATE_WORKBENCH:-0}" = "1" ] || [ "${WEWORK_DEV_ISOLATE_WORKBENCH:-0}" = "true" ]; then
  ISOLATE_WORKBENCH="1"
else
  ISOLATE_WORKBENCH="0"
fi

require_command() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: required command is unavailable: $1" >&2
    exit 1
  fi
}

git_branch_name() {
  git -C "$PROJECT_DIR" branch --show-current 2>/dev/null || true
}

build_stable_id() {
  node -e "
    const { createHash } = require('node:crypto')
    process.stdout.write(
      createHash('sha256').update(process.argv[1]).digest('hex').slice(0, 12)
    )
  " "$1"
}

prepare_dev_electron_app() {
  local source_app="$1"
  local electron_version
  local variant_id
  local bundle_root
  local target_app
  local temporary_app
  local info_plist
  local source_executable
  local target_executable

  electron_version="$(plutil -extract CFBundleShortVersionString raw -o - "$source_app/Contents/Info.plist")"
  variant_id="$(
    build_stable_id "v3|$electron_version|$WEWORK_DEV_DOCK_TITLE|$WEWORK_APP_IDENTIFIER"
  )"
  bundle_root="$WEWORK_DEV_CACHE_ROOT/electron-apps/$WEWORK_DEV_INSTANCE_ID/$variant_id"
  target_app="$bundle_root/$WEWORK_DEV_EXECUTABLE_NAME.app"

  if [ ! -x "$target_app/Contents/MacOS/$WEWORK_DEV_EXECUTABLE_NAME" ]; then
    mkdir -p "$bundle_root"
    temporary_app="$bundle_root/.$WEWORK_DEV_EXECUTABLE_NAME.app.tmp.$$"
    rm -rf "$temporary_app"
    cp -cR "$source_app" "$temporary_app"
    info_plist="$temporary_app/Contents/Info.plist"
    source_executable="$temporary_app/Contents/MacOS/Electron"
    target_executable="$temporary_app/Contents/MacOS/$WEWORK_DEV_EXECUTABLE_NAME"
    mv "$source_executable" "$target_executable"
    plutil -replace CFBundleDisplayName -string "$WEWORK_DEV_DOCK_TITLE" "$info_plist"
    plutil -replace CFBundleName -string "$WEWORK_DEV_DOCK_TITLE" "$info_plist"
    plutil -replace CFBundleExecutable -string "$WEWORK_DEV_EXECUTABLE_NAME" "$info_plist"
    plutil -replace CFBundleIdentifier -string "$WEWORK_APP_IDENTIFIER" "$info_plist"
    codesign --force --deep --sign - "$temporary_app"
    if [ -e "$target_app" ]; then
      rm -rf "$temporary_app"
    else
      mv "$temporary_app" "$target_app"
    fi
  fi

  echo "$target_app"
}

resolve_macos_target() {
  case "$(uname -m)" in
    arm64)
      echo "aarch64-apple-darwin"
      ;;
    x86_64)
      echo "x86_64-apple-darwin"
      ;;
    *)
      echo "Error: unsupported macOS architecture: $(uname -m)" >&2
      exit 1
      ;;
  esac
}

DEV_LAUNCH_DIR=""
DEV_STDOUT_PID=""
DEV_STDERR_PID=""

cleanup() {
  if [ -n "$WEWORK_APP_WATCH_PID" ] && kill -0 "$WEWORK_APP_WATCH_PID" 2>/dev/null; then
    kill "$WEWORK_APP_WATCH_PID" 2>/dev/null || true
    wait "$WEWORK_APP_WATCH_PID" 2>/dev/null || true
  fi
  if [ -n "$WEWORK_APP_WATCH_READY_FILE" ]; then
    rm -f "$WEWORK_APP_WATCH_READY_FILE"
  fi
  if [ -n "$EXECUTOR_BINARY_TEMP" ]; then
    rm -f "$EXECUTOR_BINARY_TEMP"
  fi
  if [ -n "$DEV_LAUNCH_DIR" ]; then
    rm -f "$DEV_LAUNCH_DIR/running"
    if [ -n "$DEV_STDOUT_PID" ]; then kill "$DEV_STDOUT_PID" 2>/dev/null || true; fi
    if [ -n "$DEV_STDERR_PID" ]; then kill "$DEV_STDERR_PID" 2>/dev/null || true; fi
    rm -f "$DEV_LAUNCH_DIR/stdout" "$DEV_LAUNCH_DIR/stderr" "$DEV_LAUNCH_DIR/exit"
    rmdir "$DEV_LAUNCH_DIR"
  fi
}

trap cleanup EXIT

require_command git
require_command node
require_command pnpm
require_command cargo
require_command plutil
require_command codesign

MACOS_TARGET="$(resolve_macos_target)"
export WEWORK_DEV_WORKTREE="$PROJECT_DIR"
export WEWORK_DEV_BRANCH="$(git_branch_name)"
DEV_IDENTITY_OUTPUT="$(
  node "$SCRIPT_DIR/resolve-dev-instance-identity.mjs" "$PROJECT_DIR" "$WEWORK_DEV_BRANCH"
)"
DEV_IDENTITY_FIELDS=()
while IFS= read -r value; do
  DEV_IDENTITY_FIELDS+=("$value")
done <<<"$DEV_IDENTITY_OUTPUT"
if [ "${#DEV_IDENTITY_FIELDS[@]}" -ne 6 ]; then
  echo "Error: failed to resolve the development instance identity." >&2
  exit 1
fi
export WEWORK_PARENT_TITLE="${DEV_IDENTITY_FIELDS[0]}"
export WEWORK_DEV_TITLE="${DEV_IDENTITY_FIELDS[1]}"
export WEWORK_DEV_INSTANCE_ID="${DEV_IDENTITY_FIELDS[2]}"
export WEWORK_DEV_INSTANCE_LABEL="${DEV_IDENTITY_FIELDS[3]}"
export WEWORK_DEV_DOCK_TITLE="${DEV_IDENTITY_FIELDS[4]}"
export WEWORK_DEV_EXECUTABLE_NAME="${DEV_IDENTITY_FIELDS[5]}"
export WEWORK_APP_IDENTIFIER="${WEWORK_DEV_APP_IDENTIFIER:-io.wecode.wework.dev.$WEWORK_DEV_INSTANCE_ID}"
if [[ "$WEWORK_APP_IDENTIFIER" != io.wecode.wework.dev.* ]]; then
  echo "Error: development app identifiers must start with io.wecode.wework.dev." >&2
  exit 1
fi
if ! WEWORK_USER_DATA_DIR="$(
  node "$SCRIPT_DIR/resolve-dev-user-data.mjs" "$PROJECT_DIR" "${WEWORK_DEV_USER_DATA_DIR:-}"
)"; then
  echo "Error: failed to resolve the development user data directory." >&2
  exit 1
fi
if [ -z "$WEWORK_USER_DATA_DIR" ]; then
  echo "Error: resolved development user data directory is empty." >&2
  exit 1
fi
export WEWORK_USER_DATA_DIR
# A terminal opened by an installed release inherits its activation state.
# Development owns a separate data directory and must not enter that release.
wework_clear_release_environment
export WEWORK_IMPORT_LEGACY_DEVELOPMENT_HISTORY="$IMPORT_LEGACY_DEVELOPMENT_HISTORY"
export WEWORK_DEV_ISOLATE_WORKBENCH="$ISOLATE_WORKBENCH"
unset WEWORK_DEV_APP_IDENTIFIER
unset WEWORK_DEV_USER_DATA_DIR
export VITE_WEWORK_DEV_TITLE="$WEWORK_DEV_TITLE"
export VITE_WEWORK_DEV_WORKTREE="$WEWORK_DEV_WORKTREE"
export VITE_WEWORK_DEV_BRANCH="$WEWORK_DEV_BRANCH"
export VITE_WEWORK_PARENT_TITLE="${WEWORK_PARENT_TITLE:-}"
export VITE_WEWORK_PARENT_PROJECT="${WEWORK_PARENT_PROJECT:-}"
export VITE_WEWORK_PARENT_WORKSPACE="${WEWORK_PARENT_WORKSPACE:-}"
export VITE_WEGENT_BACKEND_URL="${VITE_WEGENT_BACKEND_URL:-$(wework_resolve_backend_base_url)}"
export VITE_WEWORK_RELEASE_CHANNEL="${VITE_WEWORK_RELEASE_CHANNEL:-development}"
export VITE_WEWORK_RUNTIME_MODE="${VITE_WEWORK_RUNTIME_MODE:-local-first}"
export ELECTRON_GET_USE_PROXY="${ELECTRON_GET_USE_PROXY:-true}"
unset WEGENT_EXECUTOR_BINARY
PREBUILD_SOURCE_EXECUTOR="false"
if [ -n "${WEWORK_DEV_EXECUTOR_PATH:-}" ]; then
  export WEWORK_EXECUTOR_PATH="$WEWORK_DEV_EXECUTOR_PATH"
else
  MANAGED_SOURCE_EXECUTOR="true"
  configure_wegent_cargo_target_dir "$PROJECT_DIR" "executor-dev"
  MANAGED_SOURCE_EXECUTOR_BINARY="$(
    cargo_target_binary_path "$PROJECT_DIR/executor" debug wegent-executor
  )"
  export WEGENT_EXECUTOR_BINARY="$WEWORK_DIR/node_modules/.cache/wework-executor-dev/wegent-executor"
  export WEWORK_EXECUTOR_PATH="$WEGENT_EXECUTOR_BINARY"
  export WEGENT_EXECUTOR_DEV_BUILD_ID="$WEWORK_DEV_INSTANCE_ID"
  PREBUILD_SOURCE_EXECUTOR="true"
fi
export WEWORK_DEV_CACHE_ROOT="${WEWORK_DEV_CACHE_ROOT:-$HOME/Library/Caches/wegent/wework-dev}"
export WEWORK_HARNESS_RUNTIME_ASSET_CACHE_ROOT="${WEWORK_HARNESS_RUNTIME_ASSET_CACHE_ROOT:-$WEWORK_DEV_CACHE_ROOT/harness-runtime}"
if [ -n "${WEWORK_DEV_HARNESS_RUNTIME_ROOT:-}" ]; then
  export WEWORK_HARNESS_RUNTIME_ROOT="$WEWORK_DEV_HARNESS_RUNTIME_ROOT"
else
  export WEWORK_HARNESS_RUNTIME_ROOT="$WEWORK_DIR/node_modules/.cache/harness-runtime-dev"
  MANAGED_HARNESS_RUNTIME="true"
fi
export WEWORK_COMPONENT_RESOURCES_ROOT="${WEWORK_DEV_COMPONENT_RESOURCES:-$WEWORK_DIR/node_modules/.cache/wework-electron-dev-resources}"
export WEWORK_CORE_PLUGIN_ROOT="$WEWORK_COMPONENT_RESOURCES_ROOT/wework-core-plugins"
export WEWORK_APP_HOT_RELOAD="1"
export WEWORK_APP_WEB_ROOT="$WEWORK_DIR/dsh/app-wework/web"

if [ -n "${WEWORK_DEV_CODEX_BINARY:-}" ]; then
  export CODEX_BINARY_PATH="$WEWORK_DEV_CODEX_BINARY"
else
  export CODEX_BINARY_PATH="$WEWORK_DIR/resources/binaries/codex/$MACOS_TARGET/vendor/$MACOS_TARGET/bin/codex"
fi
if [ -n "${WEWORK_DEV_DWS_BINARY:-}" ]; then
  export DWS_BINARY_PATH="$WEWORK_DEV_DWS_BINARY"
else
  export DWS_BINARY_PATH="$WEWORK_DIR/resources/binaries/dws-$MACOS_TARGET"
  MANAGED_DWS_BINARY="true"
fi

print_configuration() {
  echo "Starting Wework macOS app"
  echo "  WEWORK_DEV_TITLE=$WEWORK_DEV_TITLE"
  echo "  WEWORK_DEV_WORKTREE=$WEWORK_DEV_WORKTREE"
  echo "  WEWORK_DEV_BRANCH=${WEWORK_DEV_BRANCH:-<detached>}"
  echo "  WEWORK_DEV_INSTANCE_LABEL=$WEWORK_DEV_INSTANCE_LABEL"
  echo "  WEWORK_DEV_DOCK_TITLE=$WEWORK_DEV_DOCK_TITLE"
  echo "  WEWORK_DEV_EXECUTABLE_NAME=$WEWORK_DEV_EXECUTABLE_NAME"
  echo "  WEWORK_APP_IDENTIFIER=$WEWORK_APP_IDENTIFIER"
  echo "  WEWORK_USER_DATA_DIR=$WEWORK_USER_DATA_DIR"
  echo "  VITE_WEGENT_BACKEND_URL=$VITE_WEGENT_BACKEND_URL"
  echo "  WEWORK_EXECUTOR_PATH=$WEWORK_EXECUTOR_PATH"
  echo "  WEGENT_EXECUTOR_BINARY=${WEGENT_EXECUTOR_BINARY:-<managed by command>}"
  echo "  CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-<Cargo default>}"
  if [ "$ISOLATE_WORKBENCH" = "1" ]; then
    local isolated_id
    isolated_id="$(
      node -e "
        const { createHash } = require('node:crypto')
        const { resolve } = require('node:path')
        process.stdout.write(
          createHash('sha256').update(resolve(process.argv[1])).digest('hex').slice(0, 16)
        )
      " "$PROJECT_DIR"
    )"
    echo "  WEWORK_DEV_ISOLATE_WORKBENCH=1"
    echo "  Development data: $HOME/.wegent/development/worktrees/$isolated_id/workbench (isolated for this worktree)"
  else
    echo "  Development data: $HOME/.wegent/development/workbench (shared by dev worktrees)"
  fi
  echo "  WEWORK_HARNESS_RUNTIME_ASSET_CACHE_ROOT=$WEWORK_HARNESS_RUNTIME_ASSET_CACHE_ROOT"
  echo "  WEWORK_HARNESS_RUNTIME_ROOT=$WEWORK_HARNESS_RUNTIME_ROOT"
  echo "  WEWORK_COMPONENT_RESOURCES_ROOT=$WEWORK_COMPONENT_RESOURCES_ROOT"
  echo "  WEWORK_CORE_PLUGIN_ROOT=$WEWORK_CORE_PLUGIN_ROOT"
  echo "  CODEX_BINARY_PATH=$CODEX_BINARY_PATH"
  echo "  DWS_BINARY_PATH=$DWS_BINARY_PATH"
}

print_configuration
if [ "${WEWORK_DRY_RUN:-0}" = "1" ]; then
  exit 0
fi

cd "$WEWORK_DIR"
node "$SCRIPT_DIR/prepare-dev-dependencies.mjs"
if [ "$PREBUILD_SOURCE_EXECUTOR" = "true" ]; then
  build_wegent_cargo_in_target --manifest-path "$PROJECT_DIR/executor/Cargo.toml" --bin wegent-executor
fi
if [ ! -f resources/icons/32x32.png ]; then
  echo "Error: Electron development icons are unavailable." >&2
  exit 1
fi
if [ ! -f resources/bundled-plugins/wework-personal/.agents/plugins/marketplace.json ]; then
  echo "Error: Electron bundled plugins are unavailable." >&2
  exit 1
fi
if [ -z "${WEWORK_DEV_CODEX_BINARY:-}" ]; then
  WEWORK_CODEX_TARGET="$MACOS_TARGET" node "$SCRIPT_DIR/prepare-codex-binary.mjs"
fi
if [ "$MANAGED_DWS_BINARY" = "true" ]; then
  WEWORK_DWS_TARGET="$MACOS_TARGET" node "$SCRIPT_DIR/prepare-dws-binary.mjs"
fi
if [ "$MANAGED_HARNESS_RUNTIME" = "true" ]; then
  node "$SCRIPT_DIR/prepare-harness-runtime.mjs" --materialize
fi

if [ "$MANAGED_SOURCE_EXECUTOR" = "true" ]; then
  mkdir -p "$(dirname "$WEGENT_EXECUTOR_BINARY")"
  EXECUTOR_BINARY_TEMP="$WEGENT_EXECUTOR_BINARY.tmp.$$"
  cp "$MANAGED_SOURCE_EXECUTOR_BINARY" "$EXECUTOR_BINARY_TEMP"
  chmod 0755 "$EXECUTOR_BINARY_TEMP"
  mv -f "$EXECUTOR_BINARY_TEMP" "$WEGENT_EXECUTOR_BINARY"
  EXECUTOR_BINARY_TEMP=""
fi
if [ ! -x "$WEWORK_EXECUTOR_PATH" ]; then
  echo "Error: Executor command is not executable: $WEWORK_EXECUTOR_PATH" >&2
  exit 1
fi
if [ ! -x "$CODEX_BINARY_PATH" ]; then
  echo "Error: Codex binary is not executable: $CODEX_BINARY_PATH" >&2
  exit 1
fi
if [ ! -x "$DWS_BINARY_PATH" ]; then
  echo "Error: DWS binary is not executable: $DWS_BINARY_PATH" >&2
  exit 1
fi
node "$SCRIPT_DIR/prepare-dev-component-resources.mjs"
if ! WEWORK_CORE_PLUGINS_SHA256="$(
  node -e "
    const manifest = JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8'))
    process.stdout.write(manifest.components.weworkCorePlugins.sha256)
  " "$WEWORK_COMPONENT_RESOURCES_ROOT/components.json"
)"; then
  echo "Error: Failed to read core plugin checksum from component resources" >&2
  exit 1
fi
export WEWORK_CORE_PLUGINS_SHA256
WEWORK_APP_WATCH_READY_FILE="$(mktemp "${TMPDIR:-/tmp}/wework-app-watch.XXXXXX")"
rm -f "$WEWORK_APP_WATCH_READY_FILE"
export WEWORK_APP_WATCH_READY_FILE
# The hot-reload bundle is shared by launches from this checkout. The desktop
# host injects its own control channel at runtime, never into shared assets.
env -u VITE_WEWORK_DESKTOP_E2E_CONTROL_URL -u VITE_WEWORK_DESKTOP_E2E_CONTROL_TOKEN \
  -u VITE_WEWORK_E2E node "$SCRIPT_DIR/dev-wework-app-watch.mjs" &
WEWORK_APP_WATCH_PID="$!"

while [ ! -s "$WEWORK_APP_WATCH_READY_FILE" ]; do
  if ! kill -0 "$WEWORK_APP_WATCH_PID" 2>/dev/null; then
    wait "$WEWORK_APP_WATCH_PID" 2>/dev/null || true
    echo "Error: Original Wework application build watcher exited before becoming ready." >&2
    exit 1
  fi
  sleep 0.25
done

# The parent Wework terminal may expose the release app's Electron-backed Node
# runtime. A source checkout must create its own Node launcher, while the
# desktop process itself must always start in Electron app mode.
unset ELECTRON_RUN_AS_NODE
unset WEWORK_NODE_PATH
unset WEWORK_NODE_RUNTIME_KIND
pnpm --dir electron run build
SOURCE_ELECTRON_APP="$WEWORK_DIR/electron/node_modules/electron/dist/Electron.app"
DEV_ELECTRON_APP="$(prepare_dev_electron_app "$SOURCE_ELECTRON_APP")"

# LaunchServices gives this bundle its own macOS privacy identity. Direct exec
# attributes screen recording to the terminal. launchd needs local FIFO paths.
DEV_LAUNCH_DIR="$(mktemp -d /tmp/wework-dev.XXXXXXXX)"
mkfifo "$DEV_LAUNCH_DIR/stdout" "$DEV_LAUNCH_DIR/stderr"
touch "$DEV_LAUNCH_DIR/running" "$DEV_LAUNCH_DIR/exit"
cat "$DEV_LAUNCH_DIR/stdout" &
DEV_STDOUT_PID=$!
cat "$DEV_LAUNCH_DIR/stderr" >&2 &
DEV_STDERR_PID=$!
set -- "$WEWORK_DIR/electron"
if [ "${#ELECTRON_ARGS[@]}" -gt 0 ]; then
  set -- "$@" "${ELECTRON_ARGS[@]}"
fi
stop_dev_launch() {
  if [ -f "$DEV_LAUNCH_DIR/running" ]; then
    rm -f "$DEV_LAUNCH_DIR/running"
    return
  fi
  # Electron may be paused before bootstrap. Stop waiting on our own open
  # process only. A late bootstrap will see the missing directory and exit.
  if [ -n "${launch_pid:-}" ]; then
    kill -KILL "$launch_pid" 2>/dev/null || true
    wait "$launch_pid" 2>/dev/null || true
  fi
  exit 130
}
launch_pid=""
trap stop_dev_launch INT TERM HUP
(
  trap '' INT TERM HUP
  export WEWORK_DEV_LAUNCH_DIR="$DEV_LAUNCH_DIR"
  exec /usr/bin/open -nW --stdout "$DEV_LAUNCH_DIR/stdout" --stderr "$DEV_LAUNCH_DIR/stderr" \
    "$DEV_ELECTRON_APP" --args "$@"
) &
launch_pid=$!
while true; do
  if wait "$launch_pid"; then
    break
  else
    status=$?
  fi
  if [ "$status" -lt 128 ] || ! kill -0 "$launch_pid" 2>/dev/null; then exit "$status"; fi
done
trap - INT TERM HUP
# open reports launch success even if Electron failed after starting.
if [ ! -s "$DEV_LAUNCH_DIR/exit" ]; then
  echo "Error: development app exited without reporting its status." >&2
  exit 1
fi
exit "$(cat "$DEV_LAUNCH_DIR/exit")"
