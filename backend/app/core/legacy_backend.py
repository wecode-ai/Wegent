# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Forward unmatched HTTP method and path pairs to the frozen Python service."""

import httpx
from fastapi import FastAPI
from starlette.datastructures import URL, URLPath
from starlette.requests import Request
from starlette.responses import JSONResponse, RedirectResponse, StreamingResponse
from starlette.routing import BaseRoute, Match, NoMatchFound, Router, get_route_path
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
    """Let every local method and path match take precedence over Legacy."""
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
    app.router.routes.insert(0, _LegacyRoute(app.router, base, prefix))


class _LegacyRoute(BaseRoute):
    def __init__(self, router: Router, origin: httpx.URL, prefix: str) -> None:
        self.router = router
        self.origin = origin
        self.root = prefix.rstrip("/") + "/"
        # OpenTelemetry reads the route template even for partial matches.
        self.path = self.root + "{path:path}"

    def matches(self, scope: Scope) -> tuple[Match, Scope]:
        if scope["type"] != "http":
            return Match.NONE, {}
        path = get_route_path(scope)
        if (
            not path.startswith(self.root)
            or path.startswith(self.root + "mcp/")
            or ".." in path.split("/")
            or any(name.lower() == _FORWARDED for name, _ in scope.get("headers", ()))
        ):
            return Match.NONE, {}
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
            if any(
                route.matches(alternate)[0] == Match.FULL
                for route in self.router.routes
            ):
                await RedirectResponse(URL(scope=alternate))(scope, receive, send)
                return
        await _forward(self.origin, scope, receive, send)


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
