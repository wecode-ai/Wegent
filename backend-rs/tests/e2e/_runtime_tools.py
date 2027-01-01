# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Shared runtime E2E helpers, independent of backend services."""

import os
import socket
import subprocess
from typing import Any

import httpx

MANAGER = f"{os.environ.get('E2E_EXECUTOR_MANAGER_URL', 'http://localhost:8001')}/executor-manager"
IMAGE = "wegent/e2e-workspace-executor:latest"


def loopback_port_pair() -> tuple[int, int]:
    """Keep both sockets bound until the OS has assigned distinct TCP ports."""
    with socket.socket() as first, socket.socket() as second:
        first.bind(("127.0.0.1", 0))
        second.bind(("127.0.0.1", 0))
        return first.getsockname()[1], second.getsockname()[1]


def docker(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["docker", *args], check=True, capture_output=True, text=True, timeout=10
    )


def json_response(response: httpx.Response, status: int = 200) -> dict[str, Any]:
    assert response.status_code == status, (response.request.url.path, response.text)
    return response.json()
