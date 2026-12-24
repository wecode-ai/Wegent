#!/usr/bin/env bash

# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

# Runs the Backend behind the Rust migration gateway. Local launchers also
# request the pinned Legacy service for routes still awaiting migration.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPOSITORY_ROOT=${WEGENT_REPOSITORY_ROOT:-$(cd "$SCRIPT_DIR/../.." && pwd)}
BACKEND_DIR=${WEGENT_PYTHON_BACKEND_DIR:-$REPOSITORY_ROOT/backend}
BACKEND_RS_DIR=${WEGENT_RS_PROJECT_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}
RS_BINARY_NAME=${WEGENT_RS_BINARY_NAME:-wegent-backend-rs}
RS_BINARY_PATH=${WEGENT_RS_BINARY_PATH:-}

PUBLIC_HOST=${WEGENT_RS_LISTEN_HOST:-0.0.0.0}
PUBLIC_PORT=${WEGENT_RS_LISTEN_PORT:-8000}
PYTHON_UPSTREAM_PORT=${WEGENT_PYTHON_UPSTREAM_PORT:-8004}
RS_TARGET_DIR=${WEGENT_RS_TARGET_DIR:-$BACKEND_RS_DIR/target}
PYTHON_UVICORN=${WEGENT_PYTHON_UVICORN:-$BACKEND_DIR/.venv/bin/uvicorn}
PYTHON_RELOAD=${WEGENT_PYTHON_RELOAD:-true}
STATE_FILE=${WEGENT_HYBRID_STATE_FILE:-}
# Dotenv file the Rust gateway reads. An explicit value is respected as given;
# otherwise prefer the Backend's real configuration, falling back to the
# checked-in example. The path must be absolute because the gateway resolves a
# relative path against its own working directory.
RS_ENV_FILE=${WEGENT_BACKEND_RS_ENV_FILE:-}
if [ -z "$RS_ENV_FILE" ]; then
    if [ -f "$BACKEND_DIR/.env" ]; then
        RS_ENV_FILE="$BACKEND_DIR/.env"
    else
        RS_ENV_FILE="$BACKEND_DIR/.env.example"
    fi
fi
# start.sh already exports LOG_DIR for the Backend. Nest the Rust logs under a
# `rust` subdirectory of it, so both processes stay under the same service log
# directory without mixing their log files. These may be overridden directly
# without adding any new .env contract.
BREEZE_LOG_DIR=${BREEZE_LOG_DIR:-${LOG_DIR:-$REPOSITORY_ROOT/logs/backend}/rust}
BREEZE_PROFILE_LOG_PATH=${BREEZE_PROFILE_LOG_PATH:-$BREEZE_LOG_DIR/profile.log}

show_help() {
    cat <<EOF
Usage: $0 [OPTIONS]

Options:
  --host HOST          Public Rust gateway host (default: 0.0.0.0)
  --port PORT          Public Rust gateway port (default: 8000)
  -h, --help           Show this help message

Environment:
  WEGENT_REPOSITORY_ROOT       Wegent repository containing the Python Backend
  WEGENT_PYTHON_BACKEND_DIR    Python working directory (default: repository/backend)
  WEGENT_PYTHON_UVICORN        Uvicorn executable (default: Backend .venv)
  WEGENT_PYTHON_RELOAD         true for local development, false for containers
  WEGENT_PYTHON_UPSTREAM_PORT  Loopback Python port (default: 8004)
  WEGENT_RS_PROJECT_DIR        Rust Backend project directory
  WEGENT_RS_BINARY_NAME        Rust Backend binary name
  WEGENT_RS_BINARY_PATH        Prebuilt Rust Backend binary; skips Cargo build
  WEGENT_RS_TARGET_DIR         Cargo target directory
  WEGENT_BACKEND_RS_ENV_FILE   Dotenv file for the Rust gateway
                               (default: the Backend's .env, else .env.example)
EOF
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --host)
            if [ "$#" -lt 2 ]; then
                echo "Error: --host requires a value" >&2
                exit 2
            fi
            PUBLIC_HOST=$2
            shift 2
            ;;
        --port)
            if [ "$#" -lt 2 ]; then
                echo "Error: --port requires a value" >&2
                exit 2
            fi
            PUBLIC_PORT=$2
            shift 2
            ;;
        -h|--help)
            show_help
            exit 0
            ;;
        *)
            echo "Error: unknown option $1" >&2
            show_help >&2
            exit 2
            ;;
    esac
done

validate_port() {
    local value=$1
    local label=$2
    if ! [[ "$value" =~ ^[0-9]+$ ]] || [ "$value" -lt 1 ] || [ "$value" -gt 65535 ]; then
        echo "Error: $label must be between 1 and 65535" >&2
        exit 2
    fi
}

validate_port "$PUBLIC_PORT" "public gateway port"
validate_port "$PYTHON_UPSTREAM_PORT" "Python upstream port"
if [ "$PUBLIC_PORT" = "$PYTHON_UPSTREAM_PORT" ]; then
    echo "Error: public gateway and Python upstream ports must differ" >&2
    exit 2
fi
case "$PYTHON_RELOAD" in
    true|false) ;;
    *)
        echo "Error: WEGENT_PYTHON_RELOAD must be true or false" >&2
        exit 2
        ;;
esac

if [ -z "$RS_BINARY_PATH" ] && ! command -v cargo >/dev/null 2>&1; then
    echo "Error: cargo is required for hybrid Backend mode" >&2
    exit 1
fi
if [ -n "$RS_BINARY_PATH" ] && [ ! -x "$RS_BINARY_PATH" ]; then
    echo "Error: prebuilt Rust Backend binary is not executable: $RS_BINARY_PATH" >&2
    exit 1
fi
if [ ! -x "$PYTHON_UVICORN" ]; then
    echo "Error: Backend uvicorn executable not found: $PYTHON_UVICORN" >&2
    exit 1
fi

# Match each server's actual bind address without connecting to an existing
# listener: connect can block on a full accept queue even on loopback.
PROBE_PYTHON=${PYTHON_CMD:-}
if [ -z "$PROBE_PYTHON" ]; then
    LC_ALL=C IFS= read -r -n 4096 -d '' uvicorn_shebang < "$PYTHON_UVICORN" || true
    uvicorn_shebang=${uvicorn_shebang%%$'\n'*}
    case "$uvicorn_shebang" in
        \#!/*)
            read -r uvicorn_interpreter _ <<< "${uvicorn_shebang#\#!}"
            case "$uvicorn_interpreter" in
                /*/python*|/*/pypy*)
                    if [ -x "$uvicorn_interpreter" ]; then
                        PROBE_PYTHON=$uvicorn_interpreter
                    fi
                    ;;
            esac
            ;;
    esac
fi
if [ -z "$PROBE_PYTHON" ]; then
    if command -v python3 >/dev/null 2>&1; then
        PROBE_PYTHON=python3
    elif command -v python >/dev/null 2>&1 && [[ "$(python --version 2>&1)" == "Python 3."* ]]; then
        PROBE_PYTHON=python
    else
        echo "Error: Python 3 is required for Backend port checks" >&2
        exit 1
    fi
fi
"$PROBE_PYTHON" -I -S - "$PUBLIC_HOST" "$PUBLIC_PORT" "$PYTHON_UPSTREAM_PORT" <<'PY'
import errno
import ipaddress
import socket
import sys

for host, port, label in (
    (sys.argv[1], int(sys.argv[2]), "public gateway"),
    ("127.0.0.1", int(sys.argv[3]), "Python upstream"),
):
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        print(f"Error: invalid {label} IP address: {host}", file=sys.stderr)
        sys.exit(2)
    family = socket.AF_INET6 if address.version == 6 else socket.AF_INET
    with socket.socket(family, socket.SOCK_STREAM) as listener:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            listener.bind((host, port))
            listener.listen(1)
        except OSError as error:
            if error.errno == errno.EADDRINUSE:
                print(f"Error: {label} port {port} is already in use", file=sys.stderr)
            else:
                print(f"Error: cannot bind {label} {host}:{port}: {error}", file=sys.stderr)
            sys.exit(1)
PY

BUILD_PID=""
PYTHON_PID=""
RUST_PID=""

write_state() {
    if [ -z "$STATE_FILE" ]; then
        return
    fi
    mkdir -p "$(dirname "$STATE_FILE")"
    local temporary_state="$STATE_FILE.$$"
    {
        echo "parent=$$"
        echo "build=$BUILD_PID"
        echo "python=$PYTHON_PID"
        echo "rust=$RUST_PID"
        echo "python_port=$PYTHON_UPSTREAM_PORT"
        echo "legacy_container=$LEGACY_CONTAINER"
        echo "legacy_port=$LEGACY_PORT"
    } > "$temporary_state"
    mv "$temporary_state" "$STATE_FILE"
}

IPC_RUNTIME_DIR=""
LEGACY_CONTAINER=""
LEGACY_PORT=""
cleanup() {
    trap - EXIT INT TERM
    for child_pid in "$RUST_PID" "$PYTHON_PID" "$BUILD_PID"; do
        if [ -n "$child_pid" ] && kill -0 "$child_pid" 2>/dev/null; then
            kill -TERM "$child_pid" 2>/dev/null || true
        fi
    done
    for child_pid in "$RUST_PID" "$PYTHON_PID" "$BUILD_PID"; do
        if [ -n "$child_pid" ]; then
            wait "$child_pid" 2>/dev/null || true
        fi
    done
    if [ -n "$LEGACY_CONTAINER" ]; then
        docker rm -f "$LEGACY_CONTAINER" >/dev/null 2>&1 || true
    fi
    if [ -n "$IPC_RUNTIME_DIR" ]; then
        rmdir "$IPC_RUNTIME_DIR" 2>/dev/null || true
    fi
    if [ -n "$STATE_FILE" ]; then
        rm -f "$STATE_FILE" "$STATE_FILE.$$"
    fi
}

trap 'exit 130' INT
trap 'exit 143' TERM
trap cleanup EXIT

write_state

if [ -n "$RS_BINARY_PATH" ]; then
    RS_BINARY="$RS_BINARY_PATH"
    echo "Using prebuilt Wegent Rust gateway: $RS_BINARY"
else
    RS_BINARY="$RS_TARGET_DIR/release/$RS_BINARY_NAME"
    echo "Building Wegent Rust gateway (release)..."
    # Keep inherited compiler flags and stripping from breaking macOS proc-macro loading.
    env -u RUSTFLAGS -u CARGO_ENCODED_RUSTFLAGS \
        CARGO_PROFILE_RELEASE_STRIP=false \
        CARGO_PROFILE_RELEASE_BUILD_OVERRIDE_STRIP=false \
        CARGO_TARGET_DIR="$RS_TARGET_DIR" cargo build \
        --release \
        --manifest-path "$BACKEND_RS_DIR/Cargo.toml" \
        --bin "$RS_BINARY_NAME" &
    BUILD_PID=$!
    write_state
    if wait "$BUILD_PID"; then
        BUILD_PID=""
        write_state
    else
        BUILD_STATUS=$?
        BUILD_PID=""
        write_state
        exit "$BUILD_STATUS"
    fi
fi

start_rust() {
    echo "Starting Rust gateway on http://$PUBLIC_HOST:$PUBLIC_PORT"
    echo "Fallback upstream: http://127.0.0.1:$PYTHON_UPSTREAM_PORT"
    echo "Dotenv file: $RS_ENV_FILE"
    (
        # Rust resolves its default config/example.env relative to the current
        # working directory. Run it from the Rust project root so the default and
        # any relative `--env-file` stay consistent.
        cd "$BACKEND_RS_DIR"
        export WEGENT_RS_LISTEN_HOST="$PUBLIC_HOST"
        export WEGENT_RS_LISTEN_PORT="$PUBLIC_PORT"
        export WEGENT_PYTHON_UPSTREAM_URL="http://127.0.0.1:$PYTHON_UPSTREAM_PORT"
        export WEGENT_BACKEND_RS_ENV_FILE="$RS_ENV_FILE"
        export BREEZE_LOG_DIR="$BREEZE_LOG_DIR"
        export BREEZE_PROFILE_LOG_PATH="$BREEZE_PROFILE_LOG_PATH"
        exec "$RS_BINARY"
    ) &
    RUST_PID=$!
    write_state
}

wait_for_backend() {
    local pid=$1
    local port=$2
    local label=$3
    local timeout=${WEGENT_PYTHON_READY_TIMEOUT:-180}
    local deadline=$((SECONDS + timeout))
    while kill -0 "$pid" 2>/dev/null; do
        if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
            return 0
        fi
        if [ "$SECONDS" -ge "$deadline" ]; then
            echo "Error: $label did not become ready within ${timeout}s" >&2
            return 1
        fi
        sleep 3
    done
    echo "Error: $label exited before becoming ready" >&2
    # Keep signal/failure status across the listener-to-supervisor handoff.
    # A clean exit still failed to provide a ready service.
    if wait "$pid"; then
        return 1
    else
        return $?
    fi
}

# Give each hybrid instance a private directory shared by both children.
if [ -z "${WEGENT_IPC_SOCKET:-}" ]; then
    IPC_RUNTIME_DIR=$(mktemp -d /tmp/wegent-ipc.XXXXXXXX)
    export WEGENT_IPC_SOCKET="$IPC_RUNTIME_DIR/backend.sock"
fi
# Production and CI own their Legacy services separately. For a local launch,
# resolve the endpoint before starting Rust, then let Rust migrate the database
# before starting the read-only Legacy image.
local_legacy() {
    uv run --project "$BACKEND_DIR" --no-sync python - "$RS_ENV_FILE" "$@" <<'PY'
import os
import socket
import sys

from dotenv import load_dotenv

load_dotenv(sys.argv[1], override=False, interpolate=False)
if len(sys.argv) > 2:
    os.execvp("bash", ["bash", *sys.argv[2:]])

url = os.getenv("LEGACY_BACKEND_URL", "").strip()
if url:
    print(url)
else:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        print(sock.getsockname()[1])
PY
}

if [ "${WEGENT_LOCAL_LEGACY:-}" = 1 ]; then
    LEGACY_BACKEND_URL=$(local_legacy)
    if [[ "$LEGACY_BACKEND_URL" =~ ^[0-9]+$ ]]; then
        LEGACY_PORT="$LEGACY_BACKEND_URL"
        LEGACY_BACKEND_URL="http://127.0.0.1:$LEGACY_PORT"
    fi
    export LEGACY_BACKEND_URL
fi
start_rust
wait_for_backend "$RUST_PID" "$PUBLIC_PORT" "Rust gateway"

if [ -n "${LEGACY_PORT:-}" ]; then
    LEGACY_CONTAINER="wegent-local-legacy-$$-$RANDOM"
    # Publish ownership before docker run, including during the image pull.
    write_state
    (
        # A forced stop can kill the supervisor before Docker creates the
        # container. The startup helper then owns the late cleanup.
        trap 'if ! kill -0 "$$" 2>/dev/null; then docker rm -f "$LEGACY_CONTAINER" >/dev/null 2>&1 || true; fi' EXIT
        local_legacy "$REPOSITORY_ROOT/.github/scripts/start-e2e-legacy.sh" "$LEGACY_CONTAINER" "$LEGACY_PORT"
    )
fi

echo "Starting Python Backend upstream on http://127.0.0.1:$PYTHON_UPSTREAM_PORT"
(
    cd "$BACKEND_DIR"
    export DB_INITIALIZATION_OWNER=rust
    export WEGENT_PYTHON_FALLBACK=1
    # brz-http-gateway 0.1.4 does not install hyper-util's pool timer. Keep
    # upstream sockets alive beyond the longest CI job so its pooled client
    # cannot reuse a socket that Uvicorn expired during the run.
    python_args=("${WEGENT_PYTHON_APP:-app.main:app}" \
        --host 127.0.0.1 \
        --port "$PYTHON_UPSTREAM_PORT" \
        --timeout-keep-alive 2400)
    if [ "$PYTHON_RELOAD" = "true" ]; then
        python_args+=(--reload --reload-dir . --reload-dir ../shared \
            --reload-exclude '.venv/*' --reload-exclude '__pycache__/*' \
            --reload-exclude '*.pyc' --reload-exclude '.git/*' --log-level debug)
    else
        python_args+=(--workers 1 \
            --timeout-graceful-shutdown "${GRACEFUL_SHUTDOWN_TIMEOUT:-600}" \
            --log-level info)
    fi
    exec "$PYTHON_UVICORN" "${python_args[@]}"
) &
PYTHON_PID=$!
write_state

wait_for_backend "$PYTHON_PID" "$PYTHON_UPSTREAM_PORT" "Python upstream"

while kill -0 "$PYTHON_PID" 2>/dev/null && kill -0 "$RUST_PID" 2>/dev/null; do
    sleep 1
done

set +e
if ! kill -0 "$PYTHON_PID" 2>/dev/null; then
    wait "$PYTHON_PID"
    EXIT_STATUS=$?
    echo "Python upstream exited; stopping the Rust gateway" >&2
else
    wait "$RUST_PID"
    EXIT_STATUS=$?
    echo "Rust gateway exited; stopping the Python upstream" >&2
fi
set -e
exit "$EXIT_STATUS"
