#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail

if [ "$#" -ne 7 ]; then
  echo "Usage: $0 <platform> <executor-binary> <connection-runtime-archive> <dws-binary> <version> <revision> <output-directory>" >&2
  exit 2
fi

platform="$1"
executor_binary="$2"
runtime_archive="$3"
dws_binary="$4"
version="$5"
revision="$6"
output_directory="$7"

case "$platform" in
  linux-amd64) oci_platform="linux/amd64" ;;
  linux-arm64) oci_platform="linux/arm64" ;;
  macos-arm64) oci_platform="darwin/arm64" ;;
  macos-amd64) oci_platform="darwin/amd64" ;;
  *)
    echo "Unsupported runtime bundle platform: $platform" >&2
    exit 2
    ;;
esac

archive="wegent-executor-runtime-${platform}.tar.gz"
staging="$(mktemp -d)"
trap 'rm -rf -- "$staging"' EXIT

tar -xzf "$runtime_archive" -C "$staging"
install -m 0755 "$executor_binary" "$staging/wegent-executor"
install -m 0755 "$dws_binary" "$staging/dws"

test -s "$staging/connection-runtime/connection-runtime.json"
"$staging/connection-runtime/node/node" --version
if ! "$staging/dws" version --format json | jq -es 'length == 1 and (.[0].version | type == "string" and length > 0)' >/dev/null; then
  echo "Bundled DWS did not return valid version metadata" >&2
  exit 1
fi
actual_version="$(env -u WEGENT_EXECUTOR_VERSION "$staging/wegent-executor" --version)"
if [ "$actual_version" != "$version" ]; then
  printf 'Executor version mismatch: expected %s, got %s\n' "$version" "$actual_version" >&2
  exit 1
fi

jq -n --arg version "$version" --arg revision "$revision" --arg platform "$oci_platform" \
  '{version: $version, revision: $revision, platform: $platform}' > "$staging/release.json"
mkdir -p "$output_directory"
tar -czf "$output_directory/$archive" -C "$staging" wegent-executor dws connection-runtime release.json
if command -v sha256sum >/dev/null 2>&1; then
  (cd "$output_directory" && sha256sum "$archive" > "$archive.sha256")
else
  (cd "$output_directory" && shasum -a 256 "$archive" > "$archive.sha256")
fi
