#!/usr/bin/env bash
set -euo pipefail

archive="$RUNNER_TEMP/antigravity-mac-arm64.tar.gz"
if [[ ! -f "$archive" ]]; then
  curl --fail --silent --show-error --location --max-time 90 --output "$archive" \
    https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.1-5833254750781440/darwin-arm/cli_mac_arm64.tar.gz
fi
echo "9308bbf606a651a87bce3aa554c29aad4f4e3f7cec3af0c1b1099a7446dfccaf  $archive" | shasum -a 256 --check >&2
agy_dir="$(mktemp -d "$RUNNER_TEMP/antigravity.XXXXXXXX")"
tar -xzf "$archive" -C "$agy_dir"
binary="$agy_dir/antigravity"
test "$("$binary" --version)" = "1.6.1"
printf "%s\n" "$binary"
