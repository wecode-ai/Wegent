# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import asyncio
from collections.abc import AsyncIterator
from dataclasses import replace
from unittest.mock import MagicMock

import httpx
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
from pytest_httpx import HTTPXMock, IteratorStream
from starlette.types import Message

from app.core.legacy_backend import install_legacy_backend

ORIGIN = "http://legacy:8000"


@pytest.fixture
def client() -> TestClient:
    app = FastAPI()
    install_legacy_backend(app, ORIGIN, "/api")

    @app.get("/api/knowledge-bases/{item}")
    def knowledge(item: int) -> dict[str, int]:
        if item == 405:
            raise HTTPException(405, "local decision")
        if item == 0:
            raise HTTPException(404, "unknown knowledge base")
        return {"id": item}

    return TestClient(app, follow_redirects=False)


def test_registered_routes_never_replay(
    client: TestClient, httpx_mock: HTTPXMock
) -> None:
    assert client.get("/api/knowledge-bases/1").json() == {"id": 1}
    assert client.get("/api/knowledge-bases/0").json() == {
        "detail": "unknown knowledge base"
    }
    assert client.get("/api/knowledge-bases/bad").status_code == 422
    assert client.get("/api/knowledge-bases/1/").status_code == 307
    rejected = client.get("/api/knowledge-bases/405")
    assert rejected.status_code == 405
    assert rejected.json() == {"detail": "local decision"}
    assert client.get("/api/mcp/knowledge").status_code == 404
    assert client.get("/other").status_code == 404
    assert (
        client.get("/api/unknown", headers={"x-wegent-legacy-hop": "1"}).status_code
        == 404
    )
    assert not httpx_mock.get_requests()


def test_only_the_missing_method_is_forwarded(
    client: TestClient, httpx_mock: HTTPXMock
) -> None:
    path = "/api/knowledge-bases/1"
    httpx_mock.add_response(method="POST", url=ORIGIN + path, json={"legacy": True})
    assert client.get(path).json() == {"id": 1}
    result = client.post(path, content=b"once")
    assert result.json() == {"legacy": True}
    assert [r.content for r in httpx_mock.get_requests()] == [b"once"]


def test_later_full_match_beats_earlier_method_mismatch(httpx_mock: HTTPXMock) -> None:
    app = FastAPI()

    @app.get("/api/items/{item}")
    def read(item: str) -> str:
        return item

    @app.post("/api/items/save")
    def save() -> str:
        return "saved"

    install_legacy_backend(app, ORIGIN, "/api")
    client = TestClient(app)
    assert client.post("/api/items/save").json() == "saved"
    assert app.url_path_for("read", item="one") == "/api/items/one"
    assert not httpx_mock.get_requests()


def test_missing_api_preserves_stream_and_credentials(
    client: TestClient, httpx_mock: HTTPXMock
) -> None:
    path = "/api/old/a%2Fb?x=1&x=%20"
    httpx_mock.add_response(
        url=ORIGIN + path,
        method="POST",
        status_code=201,
        stream=IteratorStream([b"one", b"two"]),
        headers=[
            ("set-cookie", "a=1"),
            ("set-cookie", "b=2"),
            ("connection", "x-private"),
            ("x-private", "drop"),
        ],
    )
    result = client.post(
        path,
        content=b"payload",
        headers={
            "authorization": "Bearer test",
            "connection": "x-hop",
            "x-hop": "drop",
        },
    )
    assert result.status_code == 201
    assert result.content == b"onetwo"
    assert result.headers.get_list("set-cookie") == ["a=1", "b=2"]
    assert "x-private" not in result.headers
    request = httpx_mock.get_request()
    assert request is not None
    assert request.content == b"payload"
    assert request.headers["authorization"] == "Bearer test"
    assert "x-hop" not in request.headers
    assert request.headers["x-wegent-legacy-hop"] == "1"


@pytest.mark.parametrize(
    ("scheme", "location", "expected"),
    [
        (
            "https",
            "http://testserver/api/old?x=1&x=%20",
            "https://testserver/api/old?x=1&x=%20",
        ),
        ("http", "http://testserver/api/old", "http://testserver/api/old"),
        ("https", "http://testserver.other/api/old", "http://testserver.other/api/old"),
        ("https", "http://testserver:8080/api/old", "http://testserver:8080/api/old"),
        ("https", "/api/old", "/api/old"),
    ],
)
def test_legacy_slash_redirect_preserves_public_scheme(
    client: TestClient, httpx_mock: HTTPXMock, scheme: str, location: str, expected: str
) -> None:
    httpx_mock.add_response(
        url=ORIGIN + "/api/old/", status_code=307, headers={"Location": location}
    )

    result = client.get(f"{scheme}://testserver/api/old/")

    assert result.status_code == 307
    assert result.headers["location"] == expected
    assert len(httpx_mock.get_requests()) == 1


def test_legacy_business_redirect_is_unchanged(
    client: TestClient, httpx_mock: HTTPXMock
) -> None:
    target = "http://testserver/callback"
    httpx_mock.add_response(
        url=ORIGIN + "/api/login", status_code=302, headers={"Location": target}
    )
    result = client.get("https://testserver/api/login")
    assert result.status_code == 302
    assert result.headers["location"] == target


def test_legacy_failure_does_not_retry(
    client: TestClient, httpx_mock: HTTPXMock
) -> None:
    httpx_mock.add_exception(httpx.ConnectError("private reason"))
    result = client.post("/api/retired")
    assert result.status_code == 502
    assert "private reason" not in result.text
    assert len(httpx_mock.get_requests()) == 1


@pytest.mark.parametrize(
    "url", ["ftp://legacy", "http://user@host", "https://host/path"]
)
def test_require_fixed_origin(url: str) -> None:
    with pytest.raises(ValueError):
        install_legacy_backend(FastAPI(), url, "/api")


async def test_legacy_never_starts_primary_jobs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import app.main as main

    monkeypatch.setattr(main.settings, "LEGACY_API_ONLY", True)
    monkeypatch.setattr(main.settings, "LEGACY_BACKEND_URL", ORIGIN)
    monkeypatch.setattr(main, "require_internal_service_token_configured", MagicMock())
    monkeypatch.setattr(main, "_load_system_initialization_state", MagicMock())
    primary = MagicMock(side_effect=AssertionError("started primary jobs"))
    monkeypatch.setattr(main, "_application_lifespan", primary)
    app = main.create_app()
    assert TestClient(app).post("/api/health").status_code == 404
    async with main.lifespan(app):
        primary.assert_not_called()


def test_instrumented_backend_serves_readiness_and_legacy_routes(
    monkeypatch: pytest.MonkeyPatch, httpx_mock: HTTPXMock
) -> None:
    from app.api.endpoints import health

    monkeypatch.setattr(health.settings, "LEGACY_API_ONLY", False)
    monkeypatch.setattr(health, "socketio_ack_ready", lambda: True)
    app = FastAPI()
    app.add_api_route("/api/shutdown/status", health.shutdown_status)
    install_legacy_backend(app, ORIGIN, "/api")
    FastAPIInstrumentor.instrument_app(app)
    client = TestClient(app)

    ready = client.get("/api/shutdown/status")
    assert ready.status_code == 200
    assert ready.json() == {"is_shutting_down": False}

    httpx_mock.add_response(url=ORIGIN + "/api/startup", json={"status": "healthy"})
    assert client.get("/api/startup").json() == {"status": "healthy"}
    assert len(httpx_mock.get_requests()) == 1


def test_legacy_paas_probes_do_not_require_socketio(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import app.main as main
    from app.api.endpoints import health

    monkeypatch.setattr(main.settings, "LEGACY_API_ONLY", True)
    ack = MagicMock(side_effect=AssertionError("Legacy has no Socket.IO listener"))
    monkeypatch.setattr(health, "socketio_ack_ready", ack)
    app = main.create_app()
    app.add_api_route("/api/shutdown/status", health.shutdown_status)
    client = TestClient(app, follow_redirects=False)

    assert client.get("/api/startup").status_code == 200
    ready = client.get("/api/shutdown/status")
    assert ready.status_code == 200
    assert ready.json() == {"is_shutting_down": False}
    monkeypatch.setattr(health.shutdown_manager, "_shutting_down", True)
    assert client.get("/api/startup").status_code == 200
    assert client.get("/api/shutdown/status").status_code == 503
    ack.assert_not_called()


def test_active_backend_installs_forwarding_only_when_configured(
    monkeypatch: pytest.MonkeyPatch, httpx_mock: HTTPXMock
) -> None:
    import app.main as main

    monkeypatch.setattr(main.settings, "LEGACY_API_ONLY", False)
    monkeypatch.setattr(main.settings, "LEGACY_BACKEND_URL", "")
    default = main.create_app()
    assert TestClient(default).get("/api/retired").status_code == 404
    assert TestClient(default).post("/api/health").status_code == 404

    monkeypatch.setattr(main.settings, "LEGACY_BACKEND_URL", ORIGIN)
    active = main.create_app()
    monkeypatch.setattr(main.settings, "LEGACY_API_ONLY", True)
    legacy = main.create_app()

    def operations(app: FastAPI) -> set[tuple[str, str]]:
        return {
            (method, route.path)
            for route in app.routes
            if isinstance(route, APIRoute)
            for method in route.methods
        }

    assert operations(active) == operations(default)
    assert ("GET", "/api/startup") not in operations(default)
    assert operations(legacy) == operations(default) | {("GET", "/api/startup")}
    assert ("GET", "/api/skill-market/available") not in operations(active)
    client = TestClient(active)
    httpx_mock.add_response(url=ORIGIN + "/api/retired", json={"legacy": True})
    assert client.get("/api/retired").json() == {"legacy": True}
    assert client.get("/health").json() == {"status": "healthy"}
    assert len(httpx_mock.get_requests()) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "media_type", ["text/event-stream", "application/octet-stream"]
)
async def test_response_capture_delivers_legacy_chunks_before_eof(
    monkeypatch: pytest.MonkeyPatch, httpx_mock: HTTPXMock, media_type: str
) -> None:
    import app.main as main
    from shared.telemetry import config, core, instrumentation

    otel = replace(
        config.get_otel_config(),
        enabled=True,
        capture_response_body=True,
        max_body_size=4,
    )
    span = MagicMock()
    monkeypatch.setattr(config, "get_otel_config", lambda *_: otel)
    monkeypatch.setattr(core, "init_telemetry", MagicMock())
    monkeypatch.setattr(core, "is_telemetry_enabled", lambda: True)
    monkeypatch.setattr(
        instrumentation, "setup_opentelemetry_instrumentation", MagicMock()
    )
    monkeypatch.setattr("opentelemetry.trace.get_current_span", lambda: span)
    monkeypatch.setattr(main.settings, "LEGACY_BACKEND_URL", ORIGIN)
    monkeypatch.setattr(main.settings, "LEGACY_API_ONLY", False)
    app = main.create_app()
    delivered = asyncio.Event()

    class Stream(httpx.AsyncByteStream):
        async def __aiter__(self) -> AsyncIterator[bytes]:
            yield b"first"
            await asyncio.wait_for(delivered.wait(), timeout=2)
            yield b"last"

    path = "/api/retired"
    httpx_mock.add_response(
        url=ORIGIN + path,
        stream=Stream(),
        headers=[
            ("content-type", media_type),
            ("set-cookie", "a=1"),
            ("set-cookie", "b=2"),
        ],
    )
    messages: list[Message] = []

    async def send(message: Message) -> None:
        messages.append(message)
        if message.get("body") == b"first":
            delivered.set()

    requests = [{"type": "http.request", "body": b""}]

    async def receive() -> Message:
        if requests:
            return requests.pop()
        await asyncio.Event().wait()
        return {"type": "http.disconnect"}

    await app(
        {
            "type": "http",
            "method": "GET",
            "path": path,
            "headers": [],
            "query_string": b"",
        },
        receive,
        send,
    )
    assert messages[0]["status"] == 200
    assert [value for key, value in messages[0]["headers"] if key == b"set-cookie"] == [
        b"a=1",
        b"b=2",
    ]
    assert [m["body"] for m in messages if m.get("body")] == [b"first", b"last"]
    if media_type == "application/octet-stream":
        span.set_attribute.assert_any_call(
            "http.response.body", "firs... [truncated, total size: 9 bytes]"
        )
    else:
        assert all(
            call.args[0] != "http.response.body"
            for call in span.set_attribute.call_args_list
        )


def test_hybrid_knowledge_boundary():
    # Router decorators run at import time. Use the real hybrid startup mode
    # without mutating the standalone router shared by the other tests.
    import os
    import subprocess
    import sys

    subprocess.run(
        [
            sys.executable,
            "-c",
            """
from unittest.mock import patch
import httpx
from fastapi.testclient import TestClient
from app.main import app

paths = {route.path for route in app.routes}
assert {"/", "/health", "/_runtime/chat-shell", "/api/internal/model-config/resolve",
        "/api/v1/knowledge-base/qa-history", "/api/mcp/knowledge",
        "/mcp/knowledge-external", "/mcp/knowledge", "/api/mcp/knowledge-external",
        "/api/retrievers", "/api/admin/public-retrievers", "/api/share/public/knowledge",
        "/api/web-scraper/create-document", "/api/knowledge-bases",
        "/api/admin/system-config/code-wiki-generation-policy"} <= paths
assert not paths.intersection({
    "/api/docs", "/mcp/system", "/api/mcp/system",
    "/api/skill-market/providers", "/api/share/join", "/api/web-scraper/scrape",
    "/api/admin/system-config/quick-access", "/api/internal/services/health",
})
client = TestClient(app)
async def legacy(request):
    assert request.url.host == "legacy"
    return httpx.Response(200, stream=httpx.ByteStream(request.url.path.encode()))

with patch("httpx.AsyncHTTPTransport", return_value=httpx.MockTransport(legacy)):
    for path in ("/api/skill-market/providers", "/api/knowledge-bases/organization-namespace"):
        assert client.get(path).text == path
    board = "/mcp/wework-space/sse"
    assert client.post(board).status_code == 404
    assert client.post("/mcp/unknown/sse").status_code == 404
    assert client.post(board, headers={"x-wegent-legacy-hop": "1"}).status_code == 404
    assert client.get("/health").json() == {"status": "healthy"}
""",
        ],
        env={
            **os.environ,
            "WEGENT_PYTHON_FALLBACK": "1",
            "LEGACY_API_ONLY": "false",
            "LEGACY_BACKEND_URL": ORIGIN,
            "EXTERNAL_KNOWLEDGE_MCP_ENABLED": "true",
        },
        check=True,
        timeout=120,
    )
