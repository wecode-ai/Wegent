#!/usr/bin/env bash

set -euo pipefail

if (($# != 4)); then
  echo "usage: $0 <repository-owner> <desktop-image> <executor-image> <backend-rs-image>" >&2
  exit 2
fi

repository_owner="${1,,}"
desktop_image="$2"
executor_image="$3"
backend_rs_image="$4"
mobile_inputs=.github/scripts/wework-desktop-mobile-inputs.txt
mobile_modules=()
# Match the same extensionless and extension-bearing candidates as Windows.
while IFS= read -r file || [[ -n "$file" ]]; do
  mobile_modules+=("${file%.*}" "${file%.*}.*")
done < "$mobile_inputs"
manifest="$(mktemp)"
trap 'rm -f "$manifest"' EXIT

git -c "safe.directory=$PWD" ls-files -s -- \
  .github/actions/build-wework-core-e2e \
  .github/actions/setup-node-workspace \
  .github/scripts/archive-wework-core-e2e-build.sh \
  .github/scripts/restore-wework-core-e2e-build.sh \
  .github/scripts/wework-core-e2e-transport.mjs \
  .github/scripts/download-actions-artifact.sh \
  .github/scripts/restore-actions-runtime.sh \
  .github/scripts/runtime-artifact.mjs \
  .github/scripts/restore-oci-runtime-binary.sh \
  docs/en/wework \
  docs/zh/wework \
  package.json \
  packages/chat-core \
  packages/collaboration \
  packages/process-explorer \
  packages/wework-worker \
  examples/project-integrations/weibo-editor \
  examples/project-workbench/customer-service \
  examples/project-workbench/weibo-hot-editor \
  packages/smart-app-sdk \
  patches \
  shared/assets \
  shared/data \
  LICENSES \
  pnpm-lock.yaml \
  pnpm-workspace.yaml \
  wework-mobile/package.json \
  "$mobile_inputs" \
  "${mobile_modules[@]}" \
  ':(exclude,glob)wework-mobile/src/**/*.test.*' \
  ':(exclude,glob)wework-mobile/src/**/*.spec.*' \
  ':(exclude,glob)wework-mobile/src/**/__tests__/**' \
  wework \
  ':(exclude)wework/e2e/**' \
  ':(exclude)wework/test-results/**' \
  >"$manifest"
# The bundled mobile client imports this config from the excluded E2E tree.
git -c "safe.directory=$PWD" ls-files -s -- \
  wework/e2e/desktop/modules/mobile-local-payload-builders.mjs >>"$manifest"

{
  printf 'desktop-image=%s\n' "$desktop_image"
  printf 'executor-image=%s\n' "$executor_image"
  printf 'backend-rs-image=%s\n' "$backend_rs_image"
} >>"$manifest"

source_digest="$(sha256sum "$manifest" | cut -d ' ' -f 1)"
reference="ghcr.io/$repository_owner/wegent-wework-core-e2e-build:v1-$source_digest"
output_file="${GITHUB_OUTPUT:-/dev/stdout}"
printf 'reference=%s\n' "$reference" >>"$output_file"
