#!/usr/bin/env bash
set -euo pipefail

# Cargo does not fingerprint RUSTC_WRAPPER flags. Rebuild the primary package
# even when an older dependency archive contains a finished executable.
target="$PWD/executor/target"
CARGO_TARGET_DIR="$target" cargo clean --locked --release --target aarch64-apple-darwin \
  --manifest-path executor/Cargo.toml --package wegent-executor
# rustc's explicit incremental directory is managed outside Cargo's fingerprints.
rm -rf "$target/aarch64-apple-darwin/release/incremental"
