# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import asyncio

import httpx
import pytest
from fastapi import FastAPI
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from pytest_httpx import HTTPXMock
from starlette.routing import Match
from starlette.types import Scope

from app.core import legacy_backend


@pytest.mark.asyncio
async def test_bounded_pool_reuses_connections_without_sharing_cookies(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    requests: list[bytes] = []
    peers: set[object] = set()
    first_started = asyncio.Event()
    release = asyncio.Event()
    closed = asyncio.Event()

    async def serve(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        peers.add(writer.get_extra_info("peername"))
        try:
            while True:
                headers = await reader.readuntil(b"\r\n\r\n")
                # HTTPX streams the empty GET body using a terminating chunk.
                if b"transfer-encoding: chunked" in headers.lower():
                    assert await reader.readexactly(5) == b"0\r\n\r\n"
                requests.append(headers.lower())
                first_started.set()
                await release.wait()
                writer.write(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n"
                    b"Set-Cookie: session=private; Path=/\r\n\r\nok"
                )
                await writer.drain()
        except asyncio.IncompleteReadError:
            pass
        finally:
            writer.close()
            await writer.wait_closed()
            closed.set()

    monkeypatch.setattr(legacy_backend, "_LIMITS", httpx.Limits(max_connections=1))
    monkeypatch.setattr(legacy_backend, "_TIMEOUT", httpx.Timeout(5, pool=0.05))
    server = await asyncio.start_server(serve, "127.0.0.1", 0)
    async with server:
        app = FastAPI()
        origin = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"
        legacy_backend.install_legacy_backend(app, origin, "/api")

        def caller() -> httpx.AsyncClient:
            return httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://public"
            )

        async with app.router.lifespan_context(app), caller() as a, caller() as b:
            first = asyncio.create_task(
                a.get("/api/old", headers={"cookie": "caller=one"})
            )
            try:
                await asyncio.wait_for(first_started.wait(), 5)
                assert (await b.get("/api/busy")).status_code == 504
            finally:
                release.set()
            assert (await first).cookies["session"] == "private"
            assert (await b.get("/api/old")).text == "ok"
            assert not closed.is_set()

        await asyncio.wait_for(closed.wait(), 5)
    assert len(peers) == 1
    assert len(requests) == 2
    assert b"cookie: caller=one" in requests[0]
    assert b"cookie:" not in requests[1]


def test_slash_lookup_only_checks_indexed_candidates(
    monkeypatch: pytest.MonkeyPatch, httpx_mock: HTTPXMock
) -> None:
    app = FastAPI()
    origin = "http://legacy:8000"
    legacy_backend.install_legacy_backend(app, origin, "/api")

    def endpoint() -> str:
        return "local"

    for i in range(128):
        app.add_api_route(f"/api/tasks/{{task}}/action-{i}", endpoint, methods=["POST"])
    app.add_api_route("/api/tasks/{task}/info", endpoint, methods=["GET"])
    app.add_api_route("/api/tasks/{task}/edit/", endpoint, methods=["POST"])
    app.add_api_route("/api/groups/{name:path}/members/{id:int}", endpoint)
    app.mount("/api/{id:int}/tools", FastAPI())
    app.mount("/api/{id:uuid}/tools", FastAPI())

    original = APIRoute.matches
    checked: list[str] = []

    def count_matches(route: APIRoute, scope: Scope) -> tuple[Match, Scope]:
        if scope["path"] != scope["raw_path"].decode():
            checked.append(route.path)
        return original(route, scope)

    monkeypatch.setattr(APIRoute, "matches", count_matches)
    httpx_mock.add_response(method="POST", url=origin + "/api/tasks/1/info")
    httpx_mock.add_response(url=origin + "/api/groups/a/b/members/no/")
    with TestClient(app, follow_redirects=False) as client:
        assert client.post("/api/tasks/1/info").status_code == 200
        assert checked == []
        assert client.post("/api/tasks/1/edit").status_code == 307
        assert checked == ["/api/tasks/{task}/edit/"]
        assert client.get("/api/groups/a/b/members/42/").status_code == 307
        assert client.get("/api/groups/a/b/members/no/").status_code == 200
        assert client.get("/api/42/tools").status_code == 307
    assert len(httpx_mock.get_requests()) == 2
