#!/usr/bin/env bash

set -euo pipefail

image="${1:?OCI image is required}"
source_path="${2:?source path inside the image is required}"
destination="${3:?destination path is required}"
wait_seconds="${OCI_RUNTIME_WAIT_SECONDS:-0}"
token="${GITHUB_TOKEN:-}"
actor="${GITHUB_ACTOR:-}"
producer_job="${OCI_RUNTIME_PRODUCER_JOB:-}"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temp_dir="$(mktemp -d)"
copy_log="$temp_dir/skopeo.log"

cleanup() {
  rm -rf "$temp_dir"
}
trap cleanup EXIT

credentials=()
if [[ -n "$token" && -n "$actor" ]]; then
  credentials=(--src-creds "$actor:$token")
fi

deadline=$((SECONDS + wait_seconds))
next_producer_check=$SECONDS
while true; do
  rm -rf "$temp_dir/image" "$temp_dir/bundle"
  if skopeo copy \
    --retry-times 3 \
    "${credentials[@]}" \
    "docker://$image" \
    "oci:$temp_dir/image:runtime" >"$copy_log" 2>&1; then
    umoci unpack \
      --rootless \
      --image "$temp_dir/image:runtime" \
      "$temp_dir/bundle"
    restored_source="$temp_dir/bundle/rootfs/${source_path#/}"
    test -f "$restored_source"
    mkdir -p "$(dirname "$destination")"
    restored_destination="${destination}.restore.$$"
    cp "$restored_source" "$restored_destination"
    chmod 0755 "$restored_destination"
    mv -f "$restored_destination" "$destination"
    exit 0
  fi

  if ((SECONDS >= deadline)); then
    cat "$copy_log" >&2
    echo "OCI runtime image was not available after ${wait_seconds}s: $image" >&2
    # Distinguish transport unavailability from corrupt payload or extraction failures.
    exit 75
  fi
  if [[ -n "$producer_job" ]] && ((SECONDS >= next_producer_check)); then
    probe_status=0
    ACTIONS_ARTIFACT_WORKFLOW=e2e-tests.yml \
      ACTIONS_ARTIFACT_HEAD_SHA="${RUNTIME_HEAD_SHA:?source SHA is required}" \
      ACTIONS_ARTIFACT_JOB="$producer_job" \
      ACTIONS_ARTIFACT_PUBLISH_STEP="${OCI_RUNTIME_PRODUCER_STEP:?producer publish step is required}" \
      ACTIONS_ARTIFACT_RUN_TITLE="${RUNTIME_PRODUCER_RUN_TITLE:-}" \
      "$script_dir/download-actions-artifact.sh" --check-producer || probe_status=$?
    if ((probe_status == 42)); then exit 1; fi
    next_producer_check=$((SECONDS + 15))
  fi
  sleep 2
done
