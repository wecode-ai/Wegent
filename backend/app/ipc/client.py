# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""HTTP transport for private Rust endpoints."""

import json
import os

import httpx


def socket_path() -> str:
    return os.getenv("WEGENT_IPC_SOCKET") or "/run/wegent-ipc/backend.sock"


def _body(payload: dict) -> bytes:
    # brz-http-server 0.0.42 copies the first 512 raw bytes into its slow
    # log. Keep all private fields outside that window using valid JSON
    # whitespace until the listener supports disabling body logging.
    return b" " * 512 + json.dumps(
        payload, ensure_ascii=False, allow_nan=False, separators=(",", ":")
    ).encode("utf-8")


def post(path: str, endpoint: str, payload: dict, timeout: float = 5) -> bytes:
    transport = httpx.HTTPTransport(uds=path, trust_env=False)
    with httpx.Client(transport=transport, trust_env=False, timeout=timeout) as client:
        response = client.post(
            f"http://localhost{endpoint}",
            content=_body(payload),
            headers={"Content-Type": "application/json"},
        )
        response.raise_for_status()
        return response.content


async def post_async(
    path: str, endpoint: str, payload: dict, timeout: float = 5
) -> bytes:
    transport = httpx.AsyncHTTPTransport(uds=path, trust_env=False)
    async with httpx.AsyncClient(
        transport=transport, trust_env=False, timeout=timeout
    ) as client:
        response = await client.post(
            f"http://localhost{endpoint}",
            content=_body(payload),
            headers={"Content-Type": "application/json"},
        )
        response.raise_for_status()
        return response.content
