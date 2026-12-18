# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from unittest.mock import MagicMock

import httpx
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from pytest_httpx import HTTPXMock, IteratorStream

from app.core.legacy_backend import install_legacy_backend

ORIGIN = "http://legacy:8000"


@pytest.fixture
def client() -> TestClient:
    app = FastAPI()
    install_legacy_backend(app, ORIGIN, "/api")

    @app.get("/api/knowledge-bases/{item}")
    def knowledge(item: int) -> dict[str, int]:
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
    assert client.post("/api/knowledge-bases/1").status_code == 405
    assert client.get("/api/mcp/knowledge").status_code == 404
    assert client.get("/other").status_code == 404
    assert (
        client.get("/api/unknown", headers={"x-wegent-legacy-hop": "1"}).status_code
        == 404
    )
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
    assert app.router.default == app.router.not_found
    async with main.lifespan(app):
        primary.assert_not_called()


def test_active_backend_installs_forwarding_only_when_configured(
    monkeypatch: pytest.MonkeyPatch, httpx_mock: HTTPXMock
) -> None:
    import app.main as main

    monkeypatch.setattr(main.settings, "LEGACY_API_ONLY", False)
    monkeypatch.setattr(main.settings, "LEGACY_BACKEND_URL", "")
    assert TestClient(main.create_app()).get("/api/retired").status_code == 404

    monkeypatch.setattr(main.settings, "LEGACY_BACKEND_URL", ORIGIN)
    client = TestClient(main.create_app())
    httpx_mock.add_response(url=ORIGIN + "/api/retired", json={"legacy": True})
    assert client.get("/api/retired").json() == {"legacy": True}
    assert client.get("/health").json() == {"status": "healthy"}
    assert len(httpx_mock.get_requests()) == 1
