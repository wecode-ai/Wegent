#!/usr/bin/env bash

set -euo pipefail

if (($# < 1 || $# > 2)); then
  echo "usage: $0 <executor-destination> [backend-rs-destination]" >&2
  exit 2
fi

executor_destination="$1"
backend_destination="${2:-}"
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

executor_pid=""
if [[ ! -x "$executor_destination" ]]; then
  (
    args=(
      --release --locked --target aarch64-apple-darwin
      --manifest-path executor/Cargo.toml --bin wegent-executor
    )
    if [[ "${WEWORK_DESKTOP_E2E:-false}" == true ]]; then
      level=3
      if [[ -z "$backend_destination" ]]; then
        level="${EXECUTOR_OPT_LEVEL:?}"
      fi
      args+=(
        --features antigravity-desktop-e2e
        --config "profile.release.package.wegent-executor.opt-level=$level"
      )
      if [[ "$OSTYPE" == darwin* ]]; then
        sysroot="$("${RUSTC:-rustc}" --print sysroot)"
        export WEWORK_RUSTC_LIB="${sysroot:?}/lib"
      fi
      export WEWORK_PARENT_RUSTC_WRAPPER="${RUSTC_WRAPPER:-}"
      # cc-rs recognizes sccache by file stem. Preserve its compiler wrapper
      # without changing the CC/CXX fingerprints of main's cached dependencies.
      export RUSTC_WRAPPER="$PWD/.github/actions/build-wework-macos-e2e/sccache.sh"
      export WEWORK_EXECUTOR_INCREMENTAL_DIR=""
      if [[ "$level" == 3 ]]; then
        WEWORK_EXECUTOR_INCREMENTAL_DIR="$executor_target_dir/aarch64-apple-darwin/release/incremental"
        args+=(--config profile.release.package.wegent-executor.codegen-units=1024)
      elif [[ "$level" == 1 ]]; then
        # Parallelize the performance-gated PR build without changing dependencies.
        args+=(--config profile.release.package.wegent-executor.codegen-units=256)
      elif [[ "$level" == 0 && "${WARM_EXECUTOR_TARGET:-}" != true ]]; then
        export CARGO_PROFILE_RELEASE_OPT_LEVEL=0
      fi
    fi
    CARGO_TARGET_DIR="$executor_target_dir" cargo build "${args[@]}"
    install_runtime \
      "$executor_target_dir/aarch64-apple-darwin/release/wegent-executor" \
      "$executor_destination"
  ) &
  executor_pid=$!
fi

backend_pid=""
if [[ -n "$backend_destination" && ! -x "$backend_destination" ]]; then
  (
    CARGO_PROFILE_DEV_DEBUG=0 CARGO_TARGET_DIR="$backend_target_dir" cargo build \
      --locked \
      --manifest-path backend-rs/Cargo.toml \
      --bin wegent-backend-rs
    install_runtime \
      "$backend_target_dir/debug/wegent-backend-rs" \
      "$backend_destination"
  ) &
  backend_pid=$!
fi

status=0
if [[ -n "$executor_pid" ]] && ! wait "$executor_pid"; then
  status=1
fi
if [[ -n "$backend_pid" ]] && ! wait "$backend_pid"; then
  status=1
fi
if ((status != 0)); then
  exit "$status"
fi

test -x "$executor_destination"
if [[ -n "$backend_destination" ]]; then
  test -x "$backend_destination"
fi
