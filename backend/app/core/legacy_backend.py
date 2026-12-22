# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Forward unmatched HTTP method and path pairs to the frozen Python service."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import httpx
from fastapi import APIRouter, FastAPI
from starlette.datastructures import URL, URLPath
from starlette.requests import Request
from starlette.responses import JSONResponse, RedirectResponse, StreamingResponse
from starlette.routing import BaseRoute, Match, NoMatchFound, Router, get_route_path
from starlette.types import Receive, Scope, Send

from app.core.legacy_route_index import SlashRouteIndex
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
_LIMITS = httpx.Limits(max_connections=100, max_keepalive_connections=20)
_TIMEOUT = httpx.Timeout(600, connect=5, pool=5)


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


def install_legacy_backend(
    app: FastAPI, origin: str, prefix: str, *, prefer_paths: set[str] | None = None
) -> None:
    """Prefer local matches except for explicit Legacy paths shadowed by parameters."""
    base = httpx.URL(origin)
    if (
        base.scheme not in {"http", "https"}
        or not base.host
        or base.userinfo
        or base.raw_path != b"/"
        or base.fragment
    ):
        raise ValueError("LEGACY_BACKEND_URL must be an HTTP(S) origin")
    # Starlette checks every route for a FULL match before dispatching the
    # first PARTIAL match (normally a method mismatch that would return 405).
    route = _LegacyRoute(app.router, base, prefix)
    route.prefer_paths = {prefix.rstrip("/") + path for path in prefer_paths or ()}
    app.router.routes.insert(0, route)
    app.include_router(APIRouter(lifespan=route.lifespan))


class _LegacyRoute(BaseRoute):
    def __init__(self, router: Router, origin: httpx.URL, prefix: str) -> None:
        self.router = router
        self.origin = origin
        self.prefer_paths: set[str] = set()
        self.root = prefix.rstrip("/") + "/"
        # OpenTelemetry reads the route template even for partial matches.
        self.path = self.root + "{path:path}"

        self.index: SlashRouteIndex | None = None
        self.transport: httpx.AsyncHTTPTransport | None = None

    @asynccontextmanager
    async def lifespan(self, app: FastAPI) -> AsyncIterator[None]:
        self.index = SlashRouteIndex(self.router.routes)
        try:
            yield
        finally:
            if self.transport is not None:
                await self.transport.aclose()
                self.transport = None

    def matches(self, scope: Scope) -> tuple[Match, Scope]:
        if scope["type"] != "http":
            return Match.NONE, {}
        path = get_route_path(scope)
        if (
            # The board dispatcher and installed skills use this unprefixed
            # transport. Other MCP endpoints keep their local ownership.
            (not path.startswith(self.root) and path != "/mcp/wework-space/sse")
            or path.startswith(self.root + "mcp/")
            or ".." in path.split("/")
            or any(name.lower() == _FORWARDED for name, _ in scope.get("headers", ()))
        ):
            return Match.NONE, {}
        if path in self.prefer_paths:
            return Match.FULL, {}
        return Match.PARTIAL, {}

    def url_path_for(self, name: str, /, **path_params: object) -> URLPath:
        raise NoMatchFound(name, path_params)

    async def handle(self, scope: Scope, receive: Receive, send: Send) -> None:
        # Starlette normally checks slash redirects after partial matches.
        # Preserve them only when the alternate path accepts this same method.
        if self.router.redirect_slashes and get_route_path(scope) != "/":
            path = scope["path"]
            alternate = dict(
                scope, path=path.rstrip("/") if path.endswith("/") else path + "/"
            )
            # Routes may be registered after installation, before serving.
            if self.index is None or self.index.size != len(self.router.routes):
                self.index = SlashRouteIndex(self.router.routes)
            if self.index.matches(alternate):
                await RedirectResponse(URL(scope=alternate))(scope, receive, send)
                return
        if self.transport is None:
            self.transport = httpx.AsyncHTTPTransport(trust_env=False, limits=_LIMITS)
        await _forward(self.origin, self.transport, scope, receive, send)


@trace_async("legacy_backend.forward", "backend")
async def _forward(
    base: httpx.URL,
    transport: httpx.AsyncHTTPTransport,
    scope: Scope,
    receive: Receive,
    send: Send,
) -> None:
    request = Request(scope, receive)
    path = scope.get("raw_path") or request.url.path.encode()
    query = scope["query_string"]
    url = base.copy_with(raw_path=path + (b"?" + query if query else b""))
    headers = _headers(scope["headers"])
    headers.append((_FORWARDED, b"1"))
    upstream = httpx.Request(
        request.method,
        url,
        headers=headers,
        content=request.stream(),
        extensions={"timeout": _TIMEOUT.as_dict()},
    )

    # Share only connections. The transport has no cookie jar or redirect policy.
    try:
        response = await transport.handle_async_request(upstream)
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
        # Legacy sees the internal HTTP hop when generating slash redirects.
        # Restore HTTPS only for the original authority, never external targets.
        if response.status_code == 307 and scope.get("scheme") == "https":
            location = result.headers.get("location", "")
            host = request.headers.get("host")
            if host and location.startswith(f"http://{host}/"):
                result.headers["location"] = location.replace("http:", "https:", 1)
        await result(scope, receive, send)
    finally:
        await response.aclose()
