# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Remote device startup command providers.

The default provider implements the open-source Docker onboarding behavior.
Internal distributions can replace it explicitly during application startup.
"""

import os
import re
import shlex
from dataclasses import dataclass, field
from typing import Dict, Literal, Protocol
from urllib.parse import urlparse, urlunparse

from fastapi import HTTPException, status

from app.core.config import settings
from app.core.constants import EXECUTOR_SESSION_GATEWAY_DEFAULT_PORT
from app.schemas.device import DeviceType

DEFAULT_REMOTE_DEVICE_IMAGE = "ghcr.io/wecode-ai/wegent-device:latest"
DEFAULT_REMOTE_DEVICE_BACKEND_URL = ""
DEFAULT_REMOTE_DEVICE_EXECUTOR_INSTALL_URL = (
    "https://raw.githubusercontent.com/wecode-ai/Wegent/main/"
    "executor/scripts/local_executor_install.sh"
)
# The executor home identity is consumed by the container image entrypoint,
# which refuses to reuse a volume recorded under a different device. Host
# processes keep no such marker or container workbench path, so those keys stay
# container-only. Worktree
# persistence is declared for both variants: the container pins a named volume
# and the process script pins a stable EXECUTOR_HOME under $HOME.
CONTAINER_ONLY_ENV_KEYS = frozenset(
    {"WEGENT_EXECUTOR_HOME_ID", "WEGENT_WORKBENCH_HOME"}
)


@dataclass(frozen=True)
class RemoteDeviceCommandContext:
    """Inputs shared by remote device startup command providers."""

    container_name: str
    request_scheme: str
    request_netloc: str
    request_headers: Dict[str, str]
    device_id: str
    device_name: str
    auth_token: str


@dataclass(frozen=True)
class RemoteDeviceStartupCommandData:
    """One copy-ready startup command."""

    kind: Literal["docker", "process"]
    label: str
    command: str
    description: str | None = None


@dataclass(frozen=True)
class RemoteDeviceCommandResult:
    """Provider output mapped to the public API response."""

    image: str
    env: Dict[str, str]
    command: str
    commands: list[RemoteDeviceStartupCommandData] = field(default_factory=list)


class RemoteDeviceCommandProvider(Protocol):
    """Build startup commands for one newly authenticated remote device."""

    def build(self, context: RemoteDeviceCommandContext) -> RemoteDeviceCommandResult:
        """Return Docker and optional host-process startup commands."""


def _validate_generated_url(
    value: str,
    field_name: str,
    *,
    allowed_schemes: set[str],
) -> str:
    normalized = value.strip()
    if (
        not normalized
        or any(character in normalized for character in "<>{}")
        or re.search(r"\s", normalized)
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"{field_name} must be a concrete URL, not a placeholder",
        )
    try:
        parsed = urlparse(normalized)
        hostname = parsed.hostname
        _ = parsed.port
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"{field_name} is not a valid URL",
        ) from exc
    if parsed.scheme not in allowed_schemes or not hostname:
        schemes = ", ".join(sorted(allowed_schemes))
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"{field_name} must be an absolute URL using {schemes}",
        )
    if parsed.username or parsed.password:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"{field_name} must not contain user information",
        )
    if parsed.query or parsed.fragment or parsed.path not in {"", "/"}:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"{field_name} must not contain a path, query, or fragment",
        )
    return normalized.rstrip("/")


def _validate_public_image(image: str) -> str:
    normalized = image.strip()
    if (
        not normalized
        or normalized.startswith("-")
        or re.search(r"[<>{}\s]", normalized)
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="REMOTE_DEVICE_DOCKER_IMAGE must be a valid image reference",
        )
    return normalized


def _strip_api_suffix(url: str) -> str:
    parsed = urlparse(url)
    path = parsed.path.rstrip("/")
    if path == "/api":
        path = ""
    elif path.endswith("/api"):
        path = path[: -len("/api")]
    return urlunparse(
        parsed._replace(path=path, params="", query="", fragment="")
    ).rstrip("/")


def build_process_start_command(env: Dict[str, str], install_url: str) -> str:
    env_lines = [
        f"export {key}={shlex.quote(value)}"
        for key, value in env.items()
        if key != "DEVICE_SESSION_GATEWAY_PORT"
    ]
    lines = [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "",
        f"INSTALL_URL={shlex.quote(install_url.strip())}",
        'EXECUTOR_HOME="${WEGENT_EXECUTOR_HOME:-$HOME/.wegent-executor}"',
        'EXECUTOR_BIN="${WEGENT_EXECUTOR_BIN:-$EXECUTOR_HOME/bin/wegent-executor}"',
        'LOG_DIR="${WEGENT_EXECUTOR_LOG_DIR:-$EXECUTOR_HOME/logs}"',
        'mkdir -p "$LOG_DIR"',
        "",
        "signal_process_tree() {",
        '  local sig="$1"',
        '  local root="$2"',
        '  local children=""',
        '  local child=""',
        '  children="$(ps -eo pid=,ppid= 2>/dev/null | awk -v p="$root" \'$2 == p { print $1 }\' || true)"',
        "  for child in $children; do",
        '    signal_process_tree "$sig" "$child"',
        "  done",
        '  kill -"$sig" "$root" 2>/dev/null || true',
        "}",
        "",
        "process_tree_alive() {",
        '  local root="$1"',
        '  if kill -0 "$root" 2>/dev/null; then',
        "    return 0",
        "  fi",
        '  local children=""',
        '  children="$(ps -eo pid=,ppid= 2>/dev/null | awk -v p="$root" \'$2 == p { print $1 }\' || true)"',
        '  [ -n "$children" ]',
        "}",
        "",
        "run_with_timeout() {",
        '  local limit="$1"',
        "  shift",
        "  if command -v timeout >/dev/null 2>&1 && timeout -k 5 1 true >/dev/null 2>&1; then",
        '    timeout -k 5 "$limit" "$@"',
        "    return $?",
        "  fi",
        "  local use_pgid=false",
        '  local timed_out_file=""',
        '  timed_out_file="$(mktemp)" || return 1',
        '  rm -f "$timed_out_file"',
        "  if command -v perl >/dev/null 2>&1; then",
        "    use_pgid=true",
        "    perl -e 'setpgrp(0,0); exec @ARGV or exit 127' \"$@\" &",
        "  elif command -v python3 >/dev/null 2>&1; then",
        "    use_pgid=true",
        "    python3 -c 'import os,sys; os.setpgrp(); os.execvp(sys.argv[1], sys.argv[1:])' \"$@\" &",
        "  else",
        '    "$@" &',
        "  fi",
        "  local cmd_pid=$!",
        "  (",
        '    sleep_pid=""',
        '    trap \'[ -n "$sleep_pid" ] && kill "$sleep_pid" 2>/dev/null || true; exit 0\' TERM INT',
        '    sleep "$limit" &',
        "    sleep_pid=$!",
        '    wait "$sleep_pid" 2>/dev/null || true',
        '    if [ "$use_pgid" = true ]; then',
        '      if kill -0 -- -"$cmd_pid" 2>/dev/null || kill -0 "$cmd_pid" 2>/dev/null; then',
        '        : > "$timed_out_file"',
        '        kill -TERM -- -"$cmd_pid" 2>/dev/null || kill -TERM "$cmd_pid" 2>/dev/null || true',
        "        sleep 2 &",
        "        sleep_pid=$!",
        '        wait "$sleep_pid" 2>/dev/null || true',
        '        kill -KILL -- -"$cmd_pid" 2>/dev/null || kill -KILL "$cmd_pid" 2>/dev/null || true',
        "      fi",
        '    elif process_tree_alive "$cmd_pid"; then',
        '      : > "$timed_out_file"',
        '      signal_process_tree TERM "$cmd_pid"',
        "      sleep 2 &",
        "      sleep_pid=$!",
        '      wait "$sleep_pid" 2>/dev/null || true',
        '      signal_process_tree KILL "$cmd_pid"',
        "    fi",
        "  ) >/dev/null 2>&1 &",
        "  local watchdog_pid=$!",
        "  local status=0",
        '  wait "$cmd_pid" || status=$?',
        '  kill "$watchdog_pid" 2>/dev/null || true',
        '  wait "$watchdog_pid" 2>/dev/null || true',
        '  if [ "$use_pgid" = true ]; then',
        '    if [ -f "$timed_out_file" ] || kill -0 -- -"$cmd_pid" 2>/dev/null; then',
        '      kill -TERM -- -"$cmd_pid" 2>/dev/null || true',
        "      local tries=0",
        '      while kill -0 -- -"$cmd_pid" 2>/dev/null && [ "$tries" -lt 20 ]; do',
        "        sleep 0.1 2>/dev/null || sleep 1",
        "        tries=$((tries + 1))",
        "      done",
        '      if kill -0 -- -"$cmd_pid" 2>/dev/null; then',
        '        kill -KILL -- -"$cmd_pid" 2>/dev/null || true',
        "        tries=0",
        '        while kill -0 -- -"$cmd_pid" 2>/dev/null && [ "$tries" -lt 20 ]; do',
        "          sleep 0.1 2>/dev/null || sleep 1",
        "          tries=$((tries + 1))",
        "        done",
        "      fi",
        "    fi",
        '  elif [ -f "$timed_out_file" ] || process_tree_alive "$cmd_pid"; then',
        '    signal_process_tree TERM "$cmd_pid"',
        "    local tries=0",
        '    while process_tree_alive "$cmd_pid" && [ "$tries" -lt 20 ]; do',
        "      sleep 0.1 2>/dev/null || sleep 1",
        "      tries=$((tries + 1))",
        "    done",
        '    if process_tree_alive "$cmd_pid"; then',
        '      signal_process_tree KILL "$cmd_pid"',
        "    fi",
        "  fi",
        '  if [ -f "$timed_out_file" ] && [ "$status" -eq 0 ]; then',
        "    status=124",
        "  fi",
        '  rm -f "$timed_out_file"',
        '  return "$status"',
        "}",
        "",
        "run_installer() {",
        '  local max_time="${1:-0}"',
        "  local connect_timeout=15",
        "  local deadline=0",
        "  local remaining=0",
        '  local script_tmp=""',
        "  local status=0",
        '  if [ "$max_time" -gt 0 ]; then',
        "    connect_timeout=10",
        '    if [ "$max_time" -lt "$connect_timeout" ]; then',
        '      connect_timeout="$max_time"',
        "    fi",
        "    deadline=$(( $(date +%s) + max_time ))",
        "  fi",
        '  script_tmp="$(mktemp)" || return 1',
        "  if command -v curl >/dev/null 2>&1; then",
        '    if [ "$max_time" -gt 0 ]; then',
        '      run_with_timeout "$max_time" curl -fsSL --connect-timeout "$connect_timeout" --max-time "$max_time" "$INSTALL_URL" > "$script_tmp" || status=$?',
        "    else",
        '      curl -fsSL --connect-timeout "$connect_timeout" "$INSTALL_URL" > "$script_tmp" || status=$?',
        "    fi",
        "  elif command -v wget >/dev/null 2>&1; then",
        '    if [ "$max_time" -gt 0 ]; then',
        '      run_with_timeout "$max_time" wget -qO- --connect-timeout="$connect_timeout" --timeout="$max_time" --tries=1 "$INSTALL_URL" > "$script_tmp" || status=$?',
        "    else",
        '      wget -qO- --connect-timeout="$connect_timeout" "$INSTALL_URL" > "$script_tmp" || status=$?',
        "    fi",
        "  else",
        '    rm -f "$script_tmp"',
        '    echo "curl or wget is required to install wegent-executor." >&2',
        "    return 1",
        "  fi",
        '  if [ "$status" -ne 0 ]; then',
        '    rm -f "$script_tmp"',
        '    return "$status"',
        "  fi",
        '  if [ "$max_time" -gt 0 ]; then',
        "    remaining=$(( deadline - $(date +%s) ))",
        '    if [ "$remaining" -lt 1 ]; then',
        '      rm -f "$script_tmp"',
        "      return 124",
        "    fi",
        '    run_with_timeout "$remaining" env WEGENT_EXECUTOR_HOME="$EXECUTOR_HOME" bash "$script_tmp" < /dev/null || status=$?',
        "  else",
        '    WEGENT_EXECUTOR_HOME="$EXECUTOR_HOME" bash "$script_tmp" < /dev/null || status=$?',
        "  fi",
        '  rm -f "$script_tmp"',
        '  return "$status"',
        "}",
        "",
        "NEEDS_INSTALL=false",
        "BEST_EFFORT_UPGRADE=false",
        'if [ ! -x "$EXECUTOR_BIN" ]; then',
        "  NEEDS_INSTALL=true",
        'elif [ -z "${WEGENT_EXECUTOR_BIN:-}" ]; then',
        '  INSTALL_MODE=""',
        '  if [ -f "$EXECUTOR_HOME/bin/.install-mode" ]; then',
        '    INSTALL_MODE="$(tr -d \'[:space:]\' < "$EXECUTOR_HOME/bin/.install-mode" 2>/dev/null || true)"',
        "  fi",
        '  if [ "$INSTALL_MODE" = "installing" ]; then',
        "    NEEDS_INSTALL=true",
        '  elif [ ! -s "$EXECUTOR_HOME/bin/connection-runtime/connection-runtime.json" ] || [ ! -x "$EXECUTOR_HOME/bin/dws" ]; then',
        '    if [ "$INSTALL_MODE" != "standalone" ]; then',
        "      NEEDS_INSTALL=true",
        '    elif [ "$(uname -s)" = "Linux" ]; then',
        "      NEEDS_INSTALL=true",
        "      BEST_EFFORT_UPGRADE=true",
        "    fi",
        "  fi",
        "fi",
        'if [ "$NEEDS_INSTALL" = true ]; then',
        '  if [ "$BEST_EFFORT_UPGRADE" = true ]; then',
        '    UPGRADE_TIMEOUT="${WEGENT_STANDALONE_UPGRADE_TIMEOUT_SECONDS:-30}"',
        '    UPGRADE_TIMEOUT="${UPGRADE_TIMEOUT#"${UPGRADE_TIMEOUT%%[!0]*}"}"',
        '    case "$UPGRADE_TIMEOUT" in',
        "      ''|*[!0-9]*) UPGRADE_TIMEOUT=30 ;;",
        "      *)",
        '        if [ "${#UPGRADE_TIMEOUT}" -gt 4 ] || [ "$UPGRADE_TIMEOUT" -gt 3600 ]; then',
        "          UPGRADE_TIMEOUT=3600",
        '        elif [ "$UPGRADE_TIMEOUT" -lt 1 ]; then',
        "          UPGRADE_TIMEOUT=30",
        "        fi",
        "        ;;",
        "    esac",
        '    if ! run_installer "$UPGRADE_TIMEOUT"; then',
        '      POST_INSTALL_MODE=""',
        '      if [ -f "$EXECUTOR_HOME/bin/.install-mode" ]; then',
        '        POST_INSTALL_MODE="$(tr -d \'[:space:]\' < "$EXECUTOR_HOME/bin/.install-mode" 2>/dev/null || true)"',
        "      fi",
        '      if [ "$POST_INSTALL_MODE" = "installing" ]; then',
        '        echo "wegent-executor installation was interrupted; refusing to start incomplete runtime." >&2',
        "        exit 1",
        "      fi",
        '      echo "Warning: failed to upgrade standalone wegent-executor to full runtime; continuing with existing binary." >&2',
        "    fi",
        "  else",
        "    run_installer",
        "  fi",
        "fi",
        "",
        *env_lines,
        'export DEVICE_SESSION_GATEWAY_ENABLED="${DEVICE_SESSION_GATEWAY_ENABLED:-true}"',
        'export DEVICE_SESSION_GATEWAY_HOST="${DEVICE_SESSION_GATEWAY_HOST:-0.0.0.0}"',
        (
            'export DEVICE_SESSION_GATEWAY_PORT="${DEVICE_SESSION_GATEWAY_PORT:-'
            f"{EXECUTOR_SESSION_GATEWAY_DEFAULT_PORT}"
            '}"'
        ),
        'export WEGENT_EXECUTOR_LOG_DIR="$LOG_DIR"',
        'export WEGENT_EXECUTOR_LOG_FILE="${WEGENT_EXECUTOR_LOG_FILE:-executor.log}"',
        "",
        'if ! command -v "$EXECUTOR_BIN" >/dev/null 2>&1 && [ ! -x "$EXECUTOR_BIN" ]; then',
        '  echo "wegent-executor not found after installation. Set WEGENT_EXECUTOR_BIN=/path/to/wegent-executor." >&2',
        "  exit 1",
        "fi",
        "",
        'nohup "$EXECUTOR_BIN" >>"$LOG_DIR/$WEGENT_EXECUTOR_LOG_FILE" 2>&1 &',
        'echo "wegent-executor started with PID $!"',
        'echo "Log: $LOG_DIR/$WEGENT_EXECUTOR_LOG_FILE"',
    ]
    return "\n".join(lines)


class DefaultRemoteDeviceCommandProvider:
    """Open-source remote device command policy."""

    def _get_backend_url(self, context: RemoteDeviceCommandContext) -> str:
        configured_url = os.getenv(
            "REMOTE_DEVICE_BACKEND_URL", DEFAULT_REMOTE_DEVICE_BACKEND_URL
        )
        if configured_url:
            return configured_url
        if settings.WEGENT_BACKEND_PUBLIC_URL:
            return settings.WEGENT_BACKEND_PUBLIC_URL
        host = context.request_headers.get("host", context.request_netloc)
        return f"{context.request_scheme}://{host}"

    def build(self, context: RemoteDeviceCommandContext) -> RemoteDeviceCommandResult:
        image = _validate_public_image(
            os.getenv("REMOTE_DEVICE_DOCKER_IMAGE", DEFAULT_REMOTE_DEVICE_IMAGE)
        )
        backend_url = _validate_generated_url(
            _strip_api_suffix(self._get_backend_url(context)),
            "backend_url",
            allowed_schemes={"http", "https"},
        )
        socket_url = _validate_generated_url(
            settings.WEGENT_SOCKET_URL.strip() or backend_url,
            "socket_url",
            allowed_schemes={"http", "https", "ws", "wss"},
        )
        env = {
            "DEVICE_TYPE": DeviceType.REMOTE.value,
            "DEVICE_ID": context.device_id,
            "DEVICE_NAME": context.device_name,
            "EXECUTOR_MODE": "local",
            "DEVICE_CODE_SERVER_ENABLED": "true",
            "DEVICE_TERMINAL_ENABLED": "true",
            "WEGENT_EXECUTOR_HOME_ID": context.device_id,
            "WEGENT_WORKBENCH_HOME": "/home/wegent/.wegent/workbench",
            "WEGENT_WORKTREE_PERSISTENT_STORAGE_VERIFIED": "true",
            "WEGENT_BACKEND_URL": backend_url,
            "WEGENT_SOCKET_URL": socket_url,
            "WEGENT_AUTH_TOKEN": context.auth_token,
            "DEVICE_SESSION_GATEWAY_PORT": str(EXECUTOR_SESSION_GATEWAY_DEFAULT_PORT),
        }
        docker_env = {
            key: value
            for key, value in env.items()
            if key != "DEVICE_SESSION_GATEWAY_PORT"
        }
        env_lines = [
            f"  -e {key}={shlex.quote(value)} \\" for key, value in docker_env.items()
        ]
        lines = [
            (
                'DEVICE_SESSION_GATEWAY_PORT="${DEVICE_SESSION_GATEWAY_PORT:-'
                f"{EXECUTOR_SESSION_GATEWAY_DEFAULT_PORT}"
                '}"'
            ),
            "docker run -d \\",
            f"  --name {shlex.quote(context.container_name)} \\",
            "  --restart unless-stopped \\",
        ]
        if urlparse(backend_url).hostname == "host.docker.internal":
            lines.append("  --add-host host.docker.internal:host-gateway \\")
        lines.extend(
            [
                *env_lines,
                '  -e DEVICE_SESSION_GATEWAY_PORT="$DEVICE_SESSION_GATEWAY_PORT" \\',
                '  -p "$DEVICE_SESSION_GATEWAY_PORT:$DEVICE_SESSION_GATEWAY_PORT" \\',
                f"  -v {shlex.quote(context.container_name)}-home:/home/wegent/.wecode/wegent-executor \\",
                f"  -v {shlex.quote(context.container_name)}-data:/home/wegent/.wegent \\",
                f"  {shlex.quote(image)}",
            ]
        )
        command = "\n".join(lines)
        process_env = {
            key: value
            for key, value in env.items()
            if key not in CONTAINER_ONLY_ENV_KEYS
        }
        process_command = build_process_start_command(
            process_env,
            os.getenv(
                "REMOTE_DEVICE_EXECUTOR_INSTALL_URL",
                DEFAULT_REMOTE_DEVICE_EXECUTOR_INSTALL_URL,
            ),
        )
        return RemoteDeviceCommandResult(
            image=image,
            env=env,
            command=command,
            commands=[
                RemoteDeviceStartupCommandData(
                    kind="docker",
                    label="Docker",
                    description=(
                        "Run a managed container with the executor and session gateway."
                    ),
                    command=command,
                ),
                RemoteDeviceStartupCommandData(
                    kind="process",
                    label="Process",
                    description=(
                        "Run an installed wegent-executor process directly on this machine."
                    ),
                    command=process_command,
                ),
            ],
        )


_remote_device_command_provider: RemoteDeviceCommandProvider = (
    DefaultRemoteDeviceCommandProvider()
)


def register_remote_device_command_provider(
    provider: RemoteDeviceCommandProvider,
) -> None:
    """Replace the active command provider for this application process."""
    global _remote_device_command_provider
    _remote_device_command_provider = provider


def get_remote_device_command_provider() -> RemoteDeviceCommandProvider:
    """Return the explicitly configured command provider."""
    return _remote_device_command_provider
