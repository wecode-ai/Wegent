#!/usr/bin/env bash

# Local development cloud device.
#
# Registers a real executor with the dev backend as a `device_type=cloud`
# device so project-space robot tasks can be dispatched to a "cloud device"
# on this machine for testing. The device id is stable (default
# `cloud-device-dev`), authentication defaults to a personal device API key
# (`wg-...`, matching production cloud devices), and the executor always runs
# the current source code (rebuilt when needed).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXECUTOR_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PROJECT_DIR="$(cd "$EXECUTOR_DIR/.." && pwd)"
WEWORK_DIR="$PROJECT_DIR/wework"
ENV_FILE="$PROJECT_DIR/.env"
BACKEND_ENV_FILE="$PROJECT_DIR/backend/.env"

# shellcheck source=../../scripts/lib/cargo-cache.sh
source "$PROJECT_DIR/scripts/lib/cargo-cache.sh"

COMMAND="${1:-start}"
DEVICE_ID="${DEVICE_ID:-cloud-device-dev}"
DEVICE_TYPE="${DEVICE_TYPE:-cloud}"
DEVICE_NAME="${DEVICE_NAME:-Local Dev Cloud Device}"
DEVICE_USER="${DEVICE_USER:-admin}"
DEVICE_USER_ID="${DEVICE_USER_ID:-1}"
BACKEND_URL="${WEGENT_BACKEND_URL:-http://localhost:8000}"
HOME_DIR="${CLOUD_DEVICE_HOME:-$HOME/.wegent-executor-cloud-device}"
CLOUD_DEVICE_AUTH_MODE="${CLOUD_DEVICE_AUTH_MODE:-device_key}"

usage() {
  cat <<'EOF'
Usage: bash executor/scripts/dev-cloud-device.sh [start|stop|status|restart]

Starts/keeps a local executor registered with the dev backend as a cloud
device (device_type=cloud) so cloud project-space robots can execute here.

Environment overrides:
  DEVICE_ID               Device id (default: cloud-device-dev)
  DEVICE_TYPE             Device type (default: cloud)
  DEVICE_USER             Backend user_name for the auth token (default: admin)
  DEVICE_USER_ID          Backend user id for the auth token (default: 1)
  WEGENT_BACKEND_URL      Dev backend URL (default: http://localhost:8000)
  WEGENT_AUTH_TOKEN       Pre-minted auth token override (skips minting)
  CLOUD_DEVICE_AUTH_MODE  Auth mode when WEGENT_AUTH_TOKEN is unset:
                          device_key (default) or jwt
  CLOUD_DEVICE_HOME       Data/log dir (default: $HOME/.wegent-executor-cloud-device)
  CLOUD_DEVICE_EXECUTOR_BIN
                          Executor launcher override (default: dev-reload binary)
  CARGO_TARGET_DIR        Cargo cache location; component/worktree subdirectories are added
  WEGENT_DISABLE_SHARED_CARGO_TARGET
                          Set to 1 to use the current worktree's target/executor-dev
  WEGENT_DISABLE_SCCACHE  Set to 1 to disable automatic sccache detection
EOF
}

if [ "$COMMAND" = "-h" ] || [ "$COMMAND" = "--help" ] || [ "$COMMAND" = "help" ]; then
  usage
  exit 0
fi

mkdir -p "$HOME_DIR/executor-home" "$HOME_DIR/codex"
PID_FILE="$HOME_DIR/executor.pid"
LOG_FILE="$HOME_DIR/executor.log"
DEVICE_API_KEY_FILE="$HOME_DIR/device-api-key"

load_secret_key() {
  if [ -n "${SECRET_KEY:-}" ]; then
    return 0
  fi
  if [ -f "$BACKEND_ENV_FILE" ]; then
    local backend_python="$PROJECT_DIR/backend/.venv/bin/python"
    if [ ! -x "$backend_python" ]; then
      echo "Error: Backend Python environment is missing" >&2
      exit 1
    fi
    SECRET_KEY="$("$backend_python" - "$BACKEND_ENV_FILE" <<'PY'
import sys

from dotenv import dotenv_values

print(dotenv_values(sys.argv[1]).get("SECRET_KEY", ""))
PY
)"
  fi
}

is_running() {
  [ -f "$PID_FILE" ] || return 1
  local pid
  pid="$(cat "$PID_FILE")"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}

resolve_executor_launcher() {
  if [ -n "${CLOUD_DEVICE_EXECUTOR_BIN:-}" ]; then
    printf '%s\n' "$CLOUD_DEVICE_EXECUTOR_BIN"
    return 0
  fi

  local bin
  bin="$(
    cd "$EXECUTOR_DIR"
    cargo_target_binary_path "$EXECUTOR_DIR" debug wegent-executor-dev
  )"
  echo "Building executor dev-reload binaries (first run may take a while)..." >&2
  (
    cd "$EXECUTOR_DIR"
    cargo build \
      --manifest-path "$EXECUTOR_DIR/Cargo.toml" \
      --features dev-reload \
      --bin wegent-executor-dev \
      --bin wegent-executor
  )
  printf '%s\n' "$bin"
}

resolve_codex_binary() {
  local host
  host="$(rustc -vV | awk '$1 == "host:" { print $2 }')"
  local bin="$WEWORK_DIR/resources/binaries/codex/$host/vendor/$host/bin/codex"
  if [ ! -x "$bin" ]; then
    echo "Error: prepared Codex binary missing at $bin" >&2
    echo "Run: pnpm --filter wework prepare:codex" >&2
    exit 1
  fi
  printf '%s\n' "$bin"
}

mint_jwt_token() {
  load_secret_key
  local secret="${SECRET_KEY:-}"
  if [ -z "$secret" ]; then
    echo "Error: SECRET_KEY not found in $BACKEND_ENV_FILE" >&2
    exit 1
  fi
  SECRET_KEY="$secret" uv run --no-project python - "$DEVICE_USER" "$DEVICE_USER_ID" <<'PY'
import base64
import hashlib
import hmac
import json
import os
import sys
import time

secret, user_name, user_id = os.environ["SECRET_KEY"], sys.argv[1], int(sys.argv[2])

def b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()

header = b64(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
payload = b64(
    json.dumps(
        {
            "sub": user_name,
            "user_id": user_id,
            "exp": int(time.time()) + 30 * 24 * 3600,
        }
    ).encode()
)
signing_input = f"{header}.{payload}"
signature = b64(
    hmac.new(secret.encode(), signing_input.encode(), hashlib.sha256).digest()
)
print(f"{signing_input}.{signature}")
PY
}

mint_device_api_key() {
  local key_file="$DEVICE_API_KEY_FILE"
  local meta_file="${DEVICE_API_KEY_FILE}.meta"
  local normalized_backend_url="${BACKEND_URL%/}"
  local expected_meta
  expected_meta="$(printf 'backend_url=%s\nuser_id=%s\nuser=%s\ndevice_id=%s' "$normalized_backend_url" "$DEVICE_USER_ID" "$DEVICE_USER" "$DEVICE_ID")"
  if [ -s "$key_file" ] && [ -s "$meta_file" ] && [ "$(cat "$meta_file")" = "$expected_meta" ]; then
    chmod 600 "$key_file" "$meta_file" 2>/dev/null || true
    tr -d '\r\n' <"$key_file"
    printf '\n'
    return 0
  fi

  # Use the gateway's personal-key endpoint so authentication, ownership and
  # key generation follow the same path as the web client.
  local jwt token
  jwt="$(mint_jwt_token)" || return 1
  token="$(DEVICE_JWT="$jwt" uv run --no-project python - "$normalized_backend_url" "$DEVICE_USER" <<'PY'
import json
import os
import sys
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args: object, **kwargs: object) -> None:
        return None


request = Request(
    f"{sys.argv[1]}/api/api-keys",
    data=json.dumps({"name": f"{sys.argv[2]}-remote-device"}).encode(),
    headers={
        "Authorization": f"Bearer {os.environ['DEVICE_JWT']}",
        "Content-Type": "application/json",
    },
)
with build_opener(NoRedirect).open(request, timeout=15) as response:
    key = json.load(response)["key"]
    if not isinstance(key, str) or not key.startswith("wg-"):
        raise SystemExit("Invalid device API key response")
    print(key)
PY
  )"
  if [ -z "$token" ]; then
    echo "Error: Failed to mint personal device API key" >&2
    exit 1
  fi
  (
    umask 077
    printf '%s\n' "$token" >"$key_file"
    printf '%s\n' "$expected_meta" >"$meta_file"
  )
  printf '%s\n' "$token"
}

resolve_auth_token() {
  if [ -n "${WEGENT_AUTH_TOKEN:-}" ]; then
    printf '%s\n' "$WEGENT_AUTH_TOKEN"
    return 0
  fi

  case "$CLOUD_DEVICE_AUTH_MODE" in
    device_key)
      mint_device_api_key
      ;;
    jwt)
      mint_jwt_token
      ;;
    *)
      echo "Error: Unsupported CLOUD_DEVICE_AUTH_MODE '$CLOUD_DEVICE_AUTH_MODE' (expected 'device_key' or 'jwt')" >&2
      exit 1
      ;;
  esac
}

start() {
  if is_running; then
    echo "Cloud device already running (pid $(cat "$PID_FILE"))"
    status
    return 0
  fi

  if [ -z "${WEGENT_AUTH_TOKEN:-}" ]; then
    case "$CLOUD_DEVICE_AUTH_MODE" in
      device_key) ;;
      jwt)
        load_secret_key
        if [ -z "${SECRET_KEY:-}" ]; then
          echo "Error: SECRET_KEY not found in $BACKEND_ENV_FILE" >&2
          exit 1
        fi
        ;;
      *)
        echo "Error: Unsupported CLOUD_DEVICE_AUTH_MODE '$CLOUD_DEVICE_AUTH_MODE' (expected 'device_key' or 'jwt')" >&2
        exit 1
        ;;
    esac
  fi

  if [ -z "${CLOUD_DEVICE_EXECUTOR_BIN:-}" ]; then
    configure_wegent_cargo_target_dir "$PROJECT_DIR" "executor-dev"
  fi

  local launcher
  launcher="$(resolve_executor_launcher)"
  local codex_bin
  codex_bin="$(resolve_codex_binary)"
  local token
  token="$(resolve_auth_token)"

  echo "Starting cloud device $DEVICE_ID ($DEVICE_TYPE) -> $BACKEND_URL"
  : >"$LOG_FILE"
  (
    cd "$EXECUTOR_DIR"
    env \
      WEGENT_BACKEND_URL="$BACKEND_URL" \
      WEGENT_AUTH_TOKEN="$token" \
      DEVICE_ID="$DEVICE_ID" \
      DEVICE_TYPE="$DEVICE_TYPE" \
      DEVICE_NAME="$DEVICE_NAME" \
      WEGENT_EXECUTOR_HOME="$HOME_DIR/executor-home" \
      WEGENT_CODEX_HOME="$HOME_DIR/codex" \
      CODEX_HOME="$HOME_DIR/codex" \
      CODEX_BINARY_PATH="$codex_bin" \
      WEGENT_EXECUTOR_LOG_DIR="$HOME_DIR" \
      WEGENT_EXECUTOR_SOURCE_DIR="$EXECUTOR_DIR" \
      WEGENT_EXECUTOR_PREBUILT=1 \
      python3 -c 'import os, sys; os.setsid(); os.execv(sys.argv[1], sys.argv[1:])' "$launcher" \
        >>"$LOG_FILE" 2>&1 &
    echo $! >"$PID_FILE"
  )

  local deadline=$((SECONDS + 60))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if ! is_running; then
      echo "Error: executor exited during startup; see $LOG_FILE" >&2
      tail -40 "$LOG_FILE" >&2 || true
      exit 1
    fi
    local online=""
    if command -v redis-cli >/dev/null 2>&1; then
      online="$(redis-cli -h 127.0.0.1 -p 6379 EXISTS "device:online:1:$DEVICE_ID" 2>/dev/null || true)"
    fi
    if [ "$online" = "1" ] || grep -q "local backend registered" "$LOG_FILE" 2>/dev/null; then
      break
    fi
    sleep 2
  done

  local online=""
  if command -v redis-cli >/dev/null 2>&1; then
    online="$(redis-cli -h 127.0.0.1 -p 6379 EXISTS "device:online:1:$DEVICE_ID" 2>/dev/null || true)"
  fi
  if [ "$online" != "1" ] && ! grep -q "local backend registered" "$LOG_FILE" 2>/dev/null; then
    echo "Error: executor did not register with the backend in time; see $LOG_FILE" >&2
    exit 1
  fi
  echo "Cloud device is online."
  status
}

stop() {
  if ! is_running; then
    echo "Cloud device is not running."
    return 0
  fi
  local pid
  pid="$(cat "$PID_FILE")"
  echo "Stopping cloud device (pid $pid)..."
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 1 20); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.5
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -KILL "$pid" 2>/dev/null || true
  fi
  rm -f "$PID_FILE"
  echo "Stopped."
}

status() {
  if is_running; then
    echo "Cloud device $DEVICE_ID: running (pid $(cat "$PID_FILE"))"
  else
    echo "Cloud device $DEVICE_ID: not running"
  fi
  echo "  home:   $HOME_DIR"
  echo "  log:    $LOG_FILE"
  if command -v redis-cli >/dev/null 2>&1; then
    echo "  online: $(redis-cli -h 127.0.0.1 -p 6379 EXISTS "device:online:${DEVICE_USER_ID}:$DEVICE_ID" 2>/dev/null || echo unknown)"
  fi
}

case "$COMMAND" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  status) status ;;
  *)
    echo "Unknown command: $COMMAND" >&2
    usage
    exit 2
    ;;
esac
