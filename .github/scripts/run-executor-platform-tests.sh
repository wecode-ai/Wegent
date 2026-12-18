#!/usr/bin/env bash
set -euo pipefail

# Use the same feature graph for every platform filter. Selecting subprocess
# and workspace separately rebuilt their dependencies after the Executor tests.
exec cargo test --locked --all-features --lib \
  -p wegent-executor -p wegent-native-home -p wegent-plugin-packages \
  -p wegent-subprocess -p wegent-workspace -- "$@"
