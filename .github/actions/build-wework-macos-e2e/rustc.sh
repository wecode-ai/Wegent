#!/usr/bin/env bash
set -euo pipefail

# Only the entry crate needs codegen reuse. Leave other packages cacheable by sccache.
if [[ "${CARGO_PRIMARY_PACKAGE:-}" == 1 && "${CARGO_PKG_NAME:-}" == wegent-executor ]]; then
  set -- "$@" -C "incremental=${WEWORK_EXECUTOR_INCREMENTAL_DIR:?}"
fi
if [[ -n "${WEWORK_PARENT_RUSTC_WRAPPER:-}" ]]; then
  exec "$WEWORK_PARENT_RUSTC_WRAPPER" "$@"
fi
exec "$@"
