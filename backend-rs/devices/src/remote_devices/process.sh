#!/usr/bin/env bash
set -euo pipefail

INSTALL_URL=__INSTALL_URL__
EXECUTOR_HOME="${WEGENT_EXECUTOR_HOME:-$HOME/.wegent-executor}"
EXECUTOR_BIN="${WEGENT_EXECUTOR_BIN:-$EXECUTOR_HOME/bin/wegent-executor}"
LOG_DIR="${WEGENT_EXECUTOR_LOG_DIR:-$EXECUTOR_HOME/logs}"
mkdir -p "$LOG_DIR"

run_installer() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$INSTALL_URL" | WEGENT_EXECUTOR_HOME="$EXECUTOR_HOME" bash
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- "$INSTALL_URL" | WEGENT_EXECUTOR_HOME="$EXECUTOR_HOME" bash
  else
    echo "curl or wget is required to install wegent-executor." >&2
    return 1
  fi
}

NEEDS_INSTALL=false
BEST_EFFORT_UPGRADE=false
if [ ! -x "$EXECUTOR_BIN" ]; then
  NEEDS_INSTALL=true
elif [ -z "${WEGENT_EXECUTOR_BIN:-}" ]; then
  INSTALL_MODE=""
  if [ -f "$EXECUTOR_HOME/bin/.install-mode" ]; then
    INSTALL_MODE="$(tr -d '[:space:]' < "$EXECUTOR_HOME/bin/.install-mode" 2>/dev/null || true)"
  fi
  if [ "$INSTALL_MODE" = "installing" ]; then
    NEEDS_INSTALL=true
  elif [ ! -s "$EXECUTOR_HOME/bin/connection-runtime/connection-runtime.json" ] || [ ! -x "$EXECUTOR_HOME/bin/dws" ]; then
    if [ "$INSTALL_MODE" != "standalone" ]; then
      NEEDS_INSTALL=true
    elif [ "$(uname -s)" = "Linux" ]; then
      NEEDS_INSTALL=true
      BEST_EFFORT_UPGRADE=true
    fi
  fi
fi
if [ "$NEEDS_INSTALL" = true ]; then
  if [ "$BEST_EFFORT_UPGRADE" = true ]; then
    if ! run_installer; then
      POST_INSTALL_MODE=""
      if [ -f "$EXECUTOR_HOME/bin/.install-mode" ]; then
        POST_INSTALL_MODE="$(tr -d '[:space:]' < "$EXECUTOR_HOME/bin/.install-mode" 2>/dev/null || true)"
      fi
      if [ "$POST_INSTALL_MODE" = "installing" ]; then
        echo "wegent-executor installation was interrupted; refusing to start incomplete runtime." >&2
        exit 1
      fi
      echo "Warning: failed to upgrade standalone wegent-executor to full runtime; continuing with existing binary." >&2
    fi
  else
    run_installer
  fi
fi

__EXPORTS__
export DEVICE_SESSION_GATEWAY_ENABLED="${DEVICE_SESSION_GATEWAY_ENABLED:-true}"
export DEVICE_SESSION_GATEWAY_HOST="${DEVICE_SESSION_GATEWAY_HOST:-0.0.0.0}"
export DEVICE_SESSION_GATEWAY_PORT="${DEVICE_SESSION_GATEWAY_PORT:-17888}"
export WEGENT_EXECUTOR_LOG_DIR="$LOG_DIR"
export WEGENT_EXECUTOR_LOG_FILE="${WEGENT_EXECUTOR_LOG_FILE:-executor.log}"

if ! command -v "$EXECUTOR_BIN" >/dev/null 2>&1 && [ ! -x "$EXECUTOR_BIN" ]; then
  echo "wegent-executor not found after installation. Set WEGENT_EXECUTOR_BIN=/path/to/wegent-executor." >&2
  exit 1
fi

nohup "$EXECUTOR_BIN" >>"$LOG_DIR/$WEGENT_EXECUTOR_LOG_FILE" 2>&1 &
echo "wegent-executor started with PID $!"
echo "Log: $LOG_DIR/$WEGENT_EXECUTOR_LOG_FILE"
