#!/usr/bin/env bash

set -euo pipefail

if (( $# < 2 || $# > 3 )); then
  echo "usage: $0 <executor-destination> <backend-rs-destination> [both|executor|backend-rs]" >&2
  exit 2
fi

component="${3-both}"
case "$component" in
  both|executor|backend-rs) ;;
  *) echo "Unknown runtime: $component" >&2; exit 2 ;;
esac

executor_destination="$1"
backend_destination="$2"
executor_target_dir="${WEWORK_EXECUTOR_TARGET_DIR:-$PWD/executor/target}"
backend_target_dir="${WEWORK_BACKEND_RS_TARGET_DIR:-$PWD/backend-rs/target}"

install_runtime() {
  local source="$1"
  local destination="$2"
  local temporary="${destination}.build.$$"

  mkdir -p "$(dirname "$destination")"
  cp "$source" "$temporary"
  chmod 0755 "$temporary"
  mv -f "$temporary" "$destination"
}

# Each Cargo invocation already schedules work across all runner cores. Keep
# the two final crates from competing for the same memory during codegen.
if [[ "$component" != backend-rs && ! -x "$executor_destination" ]]; then
  features=""
  if [[ "${WEWORK_DESKTOP_E2E:-false}" == true ]]; then
    features=antigravity-desktop-e2e
  fi
  CARGO_TARGET_DIR="$executor_target_dir" cargo build \
    --release \
    --locked \
    --target aarch64-apple-darwin \
    --manifest-path executor/Cargo.toml \
    --bin wegent-executor --features "$features"
  install_runtime \
    "$executor_target_dir/aarch64-apple-darwin/release/wegent-executor" \
    "$executor_destination"
fi

# Bash 3.2 does not apply errexit to a standalone [[ ... ]] failure.
if [[ ! -f "$executor_destination" || ! -s "$executor_destination" || ! -x "$executor_destination" ]]; then
  echo "Missing, empty or non-executable macOS Executor: $executor_destination" >&2
  exit 1
fi
if [[ "$component" == executor ]]; then
  exit 0
fi

if [[ ! -x "$backend_destination" ]]; then
  CARGO_PROFILE_DEV_DEBUG=0 CARGO_TARGET_DIR="$backend_target_dir" cargo build \
    --locked \
    --manifest-path backend-rs/Cargo.toml \
    --bin wegent-backend-rs
  install_runtime \
    "$backend_target_dir/debug/wegent-backend-rs" \
    "$backend_destination"
fi

test -x "$backend_destination"
