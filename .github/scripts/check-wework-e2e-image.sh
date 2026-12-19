#!/usr/bin/env bash
set -euo pipefail

image=${1:?image is required}
for attempt in 1 2 3; do
  if error=$(docker manifest inspect "$image" 2>&1 >/dev/null); then
    echo 'exists=true'
    exit 0
  fi
  printf 'Manifest lookup for %s (attempt %s): %s\n' "$image" "$attempt" "$error" >&2
  case "$error" in
    *"manifest unknown"*|*"no such manifest"*)
      echo 'exists=false'
      exit 0
      ;;
    *EOF*|*"timed out"*|*"timeout"*|*"connection reset"*|*"temporary failure"*|*"502 Bad Gateway"*|*"503 Service Unavailable"*)
      if [[ "$attempt" != 3 ]]; then
        sleep "$attempt"
        continue
      fi
      ;;
  esac
  exit 1
done
