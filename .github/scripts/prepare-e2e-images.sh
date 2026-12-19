#!/usr/bin/env bash
set -euo pipefail

# Each platform job prepares one set of images while Actions restores the
# workspace. A FIFO hands the worker's exit status to the first consumer.
state="${RUNNER_TEMP:?}/platform-e2e-images"

pull_images() (
  public_config="$(mktemp -d)"
  trap 'rm -rf "$public_config"' EXIT
  printf '{"auths":{}}\n' > "$public_config/config.json"
  docker pull "$PLATFORM_E2E_IMAGE" &
  children=("$!")
  if [[ "$USE_EXECUTOR_ARTIFACT" != true ]]; then
    # Never send the fork's registry token when fetching a public pin.
    if [[ "$EXECUTOR_E2E_IMAGE" == *@sha256:* ]]; then
      docker --config "$public_config" pull "$EXECUTOR_E2E_IMAGE" &
    else
      docker pull "$EXECUTOR_E2E_IMAGE" &
    fi
    children+=("$!")
  fi
  result=0
  for child in "${children[@]}"; do
    wait "$child" || result=$?
  done
  exit "$result"
)

case "${1:-}" in
  pull|workspace)
    mkdir "$state"
    mkfifo "$state/status"
    (
      trap 'echo "$?" > "$state/status"' EXIT
      if [[ "$1" == pull ]]; then
        pull_images
      else
        docker build --pull=false \
          --build-arg BASE_IMAGE="$PLATFORM_E2E_IMAGE" \
          --file frontend/e2e/fixtures/remote-workspace-executor/Dockerfile \
          --tag wegent/e2e-workspace-executor:latest .ci-artifacts
      fi
    ) </dev/null >"$state/output" 2>&1 &
    ;;
  wait)
    result=0
    status="$(timeout 180 cat "$state/status")" || result=$?
    cat "$state/output"
    if ((result != 0)) || [[ ! "$status" =~ ^[0-9]+$ ]]; then
      echo 'Failed to receive the E2E image preparation result within 180s' >&2
      exit 1
    fi
    rm -rf "$state"
    exit "$status"
    ;;
  *) echo 'Expected pull, workspace or wait' >&2; exit 2 ;;
esac
