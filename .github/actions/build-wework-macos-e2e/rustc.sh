#!/usr/bin/env bash
set -euo pipefail

# Changing the entire release profile invalidates the cached dependencies.
if [[ "${CARGO_PRIMARY_PACKAGE:-}" == 1 && "${CARGO_PKG_NAME:-}" == wegent-executor ]]; then
  # Local ThinLTO reoptimizes unrelated units after small source edits.
  set -- "$@" -C lto=off
  if [[ -n "${WEWORK_EXECUTOR_INCREMENTAL_DIR?}" ]]; then
    set -- "$@" -C "incremental=$WEWORK_EXECUTOR_INCREMENTAL_DIR"
  fi
fi
if [[ -n "${WEWORK_PARENT_RUSTC_WRAPPER:-}" ]]; then
  exec "$WEWORK_PARENT_RUSTC_WRAPPER" "$@"
fi
exec "$@"
