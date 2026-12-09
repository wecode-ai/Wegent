#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 <rust-target> <output-binary>" >&2
  exit 2
fi

target="$1"
output_binary="$2"

case "$target" in
  x86_64-unknown-linux-gnu | aarch64-unknown-linux-gnu | aarch64-apple-darwin | x86_64-apple-darwin)
    ext=""
    ;;
  x86_64-pc-windows-msvc)
    ext=".exe"
    ;;
  *)
    echo "Unsupported DWS target: $target" >&2
    exit 2
    ;;
esac

repository="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
manifest="$repository/wework/package.json"
staging="$(mktemp -d)"
trap 'rm -rf -- "$staging"' EXIT

# Reuse the desktop sidecar preparation with only its direct dependencies.
dws_version="$(jq -er '.devDependencies["dingtalk-workspace-cli"]' "$manifest")"
jszip_version="$(jq -er '.dependencies.jszip' "$manifest")"
npm install --prefix "$staging" --ignore-scripts --no-audit --no-fund --no-package-lock \
  "dingtalk-workspace-cli@$dws_version" "jszip@$jszip_version"
mkdir -p "$staging/scripts"
cp "$repository/wework/scripts/prepare-dws-binary.mjs" "$staging/scripts/"
WEWORK_DWS_TARGET="$target" node "$staging/scripts/prepare-dws-binary.mjs"
install -m 0755 "$staging/resources/binaries/dws-${target}${ext}" "$output_binary"
