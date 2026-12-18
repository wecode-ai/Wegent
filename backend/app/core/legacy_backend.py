# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Forward unmatched HTTP API paths to the frozen Python service."""

import httpx
from fastapi import FastAPI
from starlette.requests import Request
from starlette.responses import JSONResponse, StreamingResponse
from starlette.types import Receive, Scope, Send

from shared.telemetry.decorators import trace_async

_HOP_HEADERS = {
    b"connection",
    b"keep-alive",
    b"proxy-authenticate",
    b"proxy-authorization",
    b"proxy-connection",
    b"te",
    b"trailer",
    b"transfer-encoding",
    b"upgrade",
}
_FORWARDED = b"x-wegent-legacy-hop"


def _headers(headers: list[tuple[bytes, bytes]]) -> list[tuple[bytes, bytes]]:
    excluded = _HOP_HEADERS.union(
        name.strip().lower()
        for key, value in headers
        if key.lower() == b"connection"
        for name in value.split(b",")
    )
    return [
        (key.lower(), value) for key, value in headers if key.lower() not in excluded
    ]


def install_legacy_backend(app: FastAPI, origin: str, prefix: str) -> None:
    """Keep FastAPI's own handlers, method errors and slash redirects authoritative."""
    base = httpx.URL(origin)
    if (
        base.scheme not in {"http", "https"}
        or not base.host
        or base.userinfo
        or base.raw_path != b"/"
        or base.fragment
    ):
        raise ValueError("LEGACY_BACKEND_URL must be an HTTP(S) origin")
    default = app.router.default
    root = prefix.rstrip("/") + "/"

    async def unmatched(scope: Scope, receive: Receive, send: Send) -> None:
        path = scope["path"]
        if (
            scope["type"] != "http"
            or not path.startswith(root)
            or path.startswith(root + "mcp/")
            or ".." in path.split("/")
            or any(name.lower() == _FORWARDED for name, _ in scope["headers"])
        ):
            await default(scope, receive, send)
            return
        await _forward(base, scope, receive, send)

    app.router.default = unmatched


@trace_async("legacy_backend.forward", "backend")
async def _forward(base: httpx.URL, scope: Scope, receive: Receive, send: Send) -> None:
    request = Request(scope, receive)
    path = scope.get("raw_path") or request.url.path.encode()
    query = scope["query_string"]
    url = base.copy_with(raw_path=path + (b"?" + query if query else b""))
    headers = _headers(scope["headers"])
    headers.append((_FORWARDED, b"1"))
    upstream = httpx.Request(
        request.method, url, headers=headers, content=request.stream()
    )

    # Isolate cookies across callers and never follow redirects with their credentials.
    async with httpx.AsyncClient(
        trust_env=False, timeout=httpx.Timeout(600, connect=5)
    ) as client:
        try:
            response = await client.send(upstream, stream=True)
        except httpx.RequestError as exc:
            status = 504 if isinstance(exc, httpx.TimeoutException) else 502
            await JSONResponse({"detail": "Legacy backend unavailable"}, status)(
                scope, receive, send
            )
            return

        try:
            result = StreamingResponse(
                response.aiter_raw(), status_code=response.status_code
            )
            result.raw_headers = _headers(response.headers.raw)
            await result(scope, receive, send)
        finally:
            await response.aclose()
