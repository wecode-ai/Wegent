# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""API coverage for administrator-managed connector apps."""

import asyncio
import hmac
import json
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi.testclient import TestClient
from jose import jwt
from sqlalchemy import event
from sqlalchemy.orm import Session

from app.core.cache import cache_manager
from app.core.config import settings
from app.models.kind import Kind
from app.models.user import User
from app.schemas.connector import ConnectorAppWrite
from app.services.connector_apps import (
    CONNECTOR_APP_KIND,
    CONNECTOR_APP_NAMESPACE,
    ConnectorAppService,
    connector_app_service,
)
from app.services.connector_connections import (
    CONNECTOR_CONNECTION_KIND,
    connector_connection_service,
)
from app.services.connector_oauth import ConnectorOAuthService
from app.services.connector_oauth_registrations import save_registration
from app.services.connector_runtime import ConnectorDiscovery, ConnectorRuntimeService
from shared.utils.crypto import decrypt_sensitive_data, encrypt_sensitive_data


def _admin_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _app_payload(**overrides):
    payload = {
        "slug": "tickets",
        "name": "Tickets",
        "description": "Search the internal ticket system",
        "enabled": True,
        "visibility": "all",
        "allowed_roles": [],
        "auth_type": "none",
        "mcp_url": "https://mcp.example.test/tickets",
        "provider_headers": {"X-Tenant": "internal-secret"},
        "tool_allowlist": ["search_tickets"],
    }
    payload.update(overrides)
    return payload


def _create_app(
    db: Session,
    admin: User,
    **overrides,
):
    payload = _app_payload(**overrides)
    return connector_app_service.create_app(
        db,
        ConnectorAppWrite.model_validate(payload),
        admin,
    )


def _connector_kind(db: Session, slug: str) -> Kind:
    return (
        db.query(Kind)
        .filter(
            Kind.kind == CONNECTOR_APP_KIND,
            Kind.namespace == CONNECTOR_APP_NAMESPACE,
            Kind.name == slug,
            Kind.is_active,
        )
        .one()
    )


def test_admin_discovery_projects_tools_from_the_credential_snapshot(
    test_client: TestClient,
    test_db: Session,
    test_admin_user: User,
    test_admin_token: str,
    monkeypatch,
):
    app = _create_app(test_db, test_admin_user)
    upstream = SimpleNamespace(
        name="search_tickets",
        title=None,
        description="Search tickets",
        inputSchema={"type": "object", "properties": {}},
        annotations=None,
    )
    discover = AsyncMock(return_value=ConnectorDiscovery([upstream], None))
    monkeypatch.setattr(ConnectorRuntimeService, "_upstream_tools", discover)

    response = test_client.post(
        f"/api/admin/connector-apps/{app.id}/tools/discover",
        headers=_admin_headers(test_admin_token),
    )

    assert response.status_code == 200
    assert response.json()["tools"][0]["name"] == "tickets__search_tickets"
    discover.assert_awaited_once()


def test_admin_can_publish_app_without_secret_disclosure(
    test_client: TestClient,
    test_db: Session,
    test_admin_token: str,
):
    response = test_client.post(
        "/api/admin/connector-apps",
        headers=_admin_headers(test_admin_token),
        json=_app_payload(),
    )

    assert response.status_code == 201
    body = response.json()
    assert body["slug"] == "tickets"
    assert body["provider_headers_configured"] is True
    assert body["provider_header_names"] == ["X-Tenant"]
    assert "provider_headers" not in body

    stored = _connector_kind(test_db, "tickets")
    encrypted_headers = stored.json["spec"]["providerHeadersEncrypted"]
    assert encrypted_headers != '{"X-Tenant":"internal-secret"}'
    assert "internal-secret" in decrypt_sensitive_data(encrypted_headers)

    preserve_response = test_client.patch(
        f"/api/admin/connector-apps/{stored.id}",
        headers=_admin_headers(test_admin_token),
        json={"name": "Ticket Search"},
    )
    assert preserve_response.status_code == 200
    assert preserve_response.json()["provider_header_names"] == ["X-Tenant"]

    clear_response = test_client.patch(
        f"/api/admin/connector-apps/{stored.id}",
        headers=_admin_headers(test_admin_token),
        json={"clear_provider_headers": True},
    )
    assert clear_response.status_code == 200
    assert clear_response.json()["provider_headers_configured"] is False


def test_authorization_connector_types_are_persisted(
    test_client: TestClient,
    test_db: Session,
    test_admin_token: str,
):
    bearer_response = test_client.post(
        "/api/admin/connector-apps",
        headers=_admin_headers(test_admin_token),
        json=_app_payload(slug="bearer-app", auth_type="bearer"),
    )
    oauth_response = test_client.post(
        "/api/admin/connector-apps",
        headers=_admin_headers(test_admin_token),
        json=_app_payload(slug="oauth-app", auth_type="oauth2"),
    )

    assert bearer_response.status_code == 201
    assert bearer_response.json()["auth_type"] == "bearer"
    bearer_app = ConnectorAppService.get_app_by_slug(test_db, "bearer-app")
    assert bearer_app is not None
    assert bearer_app.auth_type == "bearer"

    assert oauth_response.status_code == 201
    assert oauth_response.json()["auth_type"] == "oauth2"
    oauth_app = ConnectorAppService.get_app_by_slug(test_db, "oauth-app")
    assert oauth_app is not None
    assert oauth_app.auth_type == "oauth2"


def test_tool_loading_mode_is_persisted(
    test_client: TestClient,
    test_db: Session,
    test_admin_token: str,
):
    default_response = test_client.post(
        "/api/admin/connector-apps",
        headers=_admin_headers(test_admin_token),
        json=_app_payload(slug="default-loading"),
    )
    lazy_response = test_client.post(
        "/api/admin/connector-apps",
        headers=_admin_headers(test_admin_token),
        json=_app_payload(
            slug="lazy-loading",
            tool_loading_mode="lazy",
            keywords=["表格", "spreadsheet"],
        ),
    )

    assert default_response.status_code == 201
    assert default_response.json()["tool_loading_mode"] == "static"
    assert lazy_response.status_code == 201
    assert lazy_response.json()["tool_loading_mode"] == "lazy"
    assert lazy_response.json()["keywords"] == ["表格", "spreadsheet"]

    stored = _connector_kind(test_db, "lazy-loading")
    assert stored.json["spec"]["toolLoadingMode"] == "lazy"
    assert stored.json["spec"]["keywords"] == ["表格", "spreadsheet"]

    update_response = test_client.patch(
        f"/api/admin/connector-apps/{stored.id}",
        headers=_admin_headers(test_admin_token),
        json={"tool_loading_mode": "static"},
    )
    assert update_response.status_code == 200
    assert update_response.json()["tool_loading_mode"] == "static"


def test_legacy_loading_mode_names_are_normalized(
    test_client: TestClient,
    test_admin_token: str,
):
    legacy_static = test_client.post(
        "/api/admin/connector-apps",
        headers=_admin_headers(test_admin_token),
        json=_app_payload(slug="legacy-static", tool_loading_mode="direct"),
    )
    legacy_lazy = test_client.post(
        "/api/admin/connector-apps",
        headers=_admin_headers(test_admin_token),
        json=_app_payload(slug="legacy-lazy", tool_loading_mode="skill"),
    )

    assert legacy_static.status_code == 201
    assert legacy_static.json()["tool_loading_mode"] == "static"
    assert legacy_lazy.status_code == 201
    assert legacy_lazy.json()["tool_loading_mode"] == "lazy"


def test_admin_can_clear_registered_oauth_client(
    test_client: TestClient,
    test_db: Session,
    test_admin_user: User,
    test_admin_token: str,
):
    app = _create_app(
        test_db,
        test_admin_user,
        slug="oauth-app",
        name="OAuth App",
        auth_type="oauth2",
    )
    spec = dict(app.row.json["spec"])
    spec["oauthClientEncrypted"] = encrypt_sensitive_data(
        json.dumps({"issuer": "https://oauth.example.test", "client_id": "client"})
    )
    app.row.json = {**app.row.json, "spec": spec}
    test_db.commit()

    response = test_client.patch(
        f"/api/admin/connector-apps/{app.id}",
        headers=_admin_headers(test_admin_token),
        json={"clear_oauth_client": True},
    )

    assert response.status_code == 200
    assert response.json()["oauth_client_registered"] is False
    stored = _connector_kind(test_db, "oauth-app")
    assert "oauthClientEncrypted" not in stored.json["spec"]


def test_admin_can_update_tool_allowlist_with_empty_oauth_scope(
    test_client: TestClient,
    test_db: Session,
    test_admin_user: User,
    test_admin_token: str,
):
    app = _create_app(
        test_db,
        test_admin_user,
        slug="oauth-app",
        name="OAuth App",
        auth_type="oauth2",
        oauth_scope=None,
    )
    allowlist = [
        "list_bases",
        "search_bases",
        "get_base",
        "list_tables",
        "search_records",
    ]

    response = test_client.patch(
        f"/api/admin/connector-apps/{app.id}",
        headers=_admin_headers(test_admin_token),
        json={"oauth_scope": None, "tool_allowlist": allowlist},
    )

    assert response.status_code == 200
    assert response.json()["tool_allowlist"] == allowlist
    assert response.json()["oauth_scope"] is None


def test_discover_oauth_connector_requires_authorization(
    test_client: TestClient,
    test_db: Session,
    test_admin_user: User,
    test_admin_token: str,
):
    app = _create_app(
        test_db,
        test_admin_user,
        slug="oauth-app",
        name="OAuth App",
        auth_type="oauth2",
    )

    response = test_client.post(
        f"/api/admin/connector-apps/{app.id}/tools/discover",
        headers=_admin_headers(test_admin_token),
    )

    assert response.status_code == 401
    assert "requires authorization" in response.json()["detail"]


@pytest.mark.parametrize(
    "mode",
    [
        "manual",
        "external",
        "disconnect_before_late_callback",
        "declined",
        "desktop",
        "desktop_declined",
    ],
)
def test_github_oauth_api_flow_connects_polls_and_disconnects(
    test_client: TestClient,
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    test_token: str,
    monkeypatch,
    mode: str,
):
    external = mode in {"external", "disconnect_before_late_callback"}
    desktop = mode in {"desktop", "desktop_declined"}
    app = _create_app(
        test_db,
        test_admin_user,
        slug="github",
        name="GitHub",
        auth_type="oauth2",
        tool_allowlist=[],
    )
    sessions: dict[str, dict] = {}
    callback_locks: set[str] = set()

    async def cache_set(key: str, value: dict, expire: int) -> bool:
        sessions[key] = dict(value)
        return True

    async def cache_get(key: str):
        value = sessions.get(key)
        return dict(value) if value else None

    async def cache_setnx(key: str, value: object, expire: int) -> bool:
        if key in callback_locks:
            return False
        callback_locks.add(key)
        return True

    monkeypatch.setattr(settings, "GITHUB_OAUTH_CLIENT_ID", "github-client")
    monkeypatch.setattr(settings, "GITHUB_OAUTH_CLIENT_SECRET", "github-secret")
    monkeypatch.setattr(settings, "CONNECTOR_OAUTH_STATE_SECRET", "state-secret")
    monkeypatch.setattr(cache_manager, "set", cache_set)
    monkeypatch.setattr(cache_manager, "get", cache_get)
    monkeypatch.setattr(cache_manager, "setnx", cache_setnx)
    monkeypatch.setattr(
        ConnectorOAuthService,
        "_exchange_code",
        AsyncMock(
            side_effect=[
                {"access_token": "github-access-token", "scope": "repo"},
                {"access_token": "different-access-token", "scope": "repo"},
                {"access_token": "reauthorized-access-token", "scope": "repo"},
            ]
        ),
    )
    monkeypatch.setattr(
        ConnectorOAuthService,
        "_fetch_github_login",
        AsyncMock(side_effect=["octocat", "different-account", "reauthorized-account"]),
    )

    path = "/api/connector-apps/github/oauth/sessions"
    headers = _admin_headers(test_token)
    payload = (
        {"authorization_ticket": _external_ticket(app.id, app.slug, test_user.id)}
        if external
        else None
    )
    if desktop:
        payload = {"source": "wework_desktop"}
    pending = []
    for _ in range(2 if external else 1):
        response = test_client.post(path, headers=headers, json=payload)
        assert response.status_code == 200
        pending.append(response.json())

    def complete(session: dict, **result: str):
        state = parse_qs(urlsplit(session["authorize_url"]).query)["state"][0]
        return test_client.get(
            "/api/connector-apps/oauth/callback",
            params={"state": state, **(result or {"code": "provider-code"})},
            headers=(
                {"Accept-Language": "en;q=0.5, zh-CN;q=0.9"}
                if external or mode == "desktop"
                else {}
            ),
        )

    def poll(session: dict):
        response = test_client.get(
            f"/api/connector-apps/oauth/sessions/{session['session_id']}/poll",
            params={"poll_token": session["poll_token"]},
            headers=headers,
        )
        assert response.status_code == 200
        return response.json()

    def disconnect():
        with monkeypatch.context() as config:
            config.setattr(settings, "GITHUB_OAUTH_CLIENT_ID", "")
            response = test_client.delete(
                "/api/connector-apps/github/connection", headers=headers
            )
        assert response.status_code == 204

    first = pending[0]
    if mode in {"declined", "desktop_declined"}:
        declined = complete(first, error="access_denied")
        assert declined.status_code == 200
        assert 'data-testid="connector-oauth-result-declined"' in declined.text
        assert "<h1>Authorization declined</h1>" in declined.text
        assert "Close this window and return to Wegent to try again." in declined.text
        assert 'data-close-countdown=""' in declined.text
        assert poll(first)["status"] == "declined"
        return

    completed = complete(first)
    assert completed.status_code == 200
    assert completed.headers["content-type"].startswith("text/html")
    assert completed.headers["cache-control"] == "no-store"
    assert 'data-testid="connector-oauth-result-success"' in completed.text
    if desktop:
        assert completed.headers["content-language"] == "zh-CN"
        assert "<title>连接器已连接 · Wework</title>" in completed.text
        assert "将在 {seconds} 秒后尝试关闭此标签页，请返回 Wework。" in completed.text
        assert "请手动关闭此浏览器标签页，然后返回 Wework。" in completed.text
    elif external:
        assert completed.headers["content-language"] == "zh-CN"
        assert "<h1>连接器已连接</h1>" in completed.text
        assert "你可以关闭此窗口，返回 Wegent 继续使用。" in completed.text
        assert 'data-close-countdown=""' in completed.text
    else:
        assert completed.headers["content-language"] == "en"
        assert "<h1>Connector is connected</h1>" in completed.text
        assert "You can close this window and return to Wegent." in completed.text
        assert 'data-close-countdown=""' in completed.text
    assert poll(first)["status"] == "success"
    assert poll(first)["connection"]["external_account_name"] == "octocat"

    if mode == "disconnect_before_late_callback":
        disconnect()
        late = pending[1]
        assert complete(late).status_code == 409
        assert poll(late)["status"] == "failed"
        assert poll(late)["error"] == "Connector was disconnected during authorization"
        assert (
            connector_connection_service.get(
                test_db, slug=app.slug, user_id=test_user.id
            )
            is None
        )

        restarted = test_client.post(path, headers=headers, json=payload)
        assert restarted.status_code == 200
        assert complete(restarted.json()).status_code == 200
        assert poll(restarted.json())["connection"]["external_account_name"] == (
            "reauthorized-account"
        )
    elif external:
        late = pending[1]
        assert complete(late).status_code == 200
        result = poll(late)
        assert result["status"] == "success"
        assert result["connection"]["external_account_name"] == "octocat"
        reused = test_client.post(path, headers=headers, json=payload)
        assert reused.status_code == 409
        assert reused.json()["detail"]["error_code"] == "CONNECTOR_ALREADY_AUTHORIZED"

    disconnect()


@pytest.mark.parametrize(
    ("claim_overrides", "expected_status"),
    [
        ({"user_id": -1}, 403),
        ({"app_id": -1}, 400),
        ({"slug": "another-connector"}, 400),
        ({"exp": 1}, 400),
        ({"aud": "other-purpose"}, 400),
    ],
)
def test_external_authorization_ticket_is_bound_to_the_user_and_app(
    test_client: TestClient,
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    test_token: str,
    claim_overrides: dict[str, str | int],
    expected_status: int,
):
    app = _create_app(test_db, test_admin_user, auth_type="oauth2")
    response = test_client.post(
        f"/api/connector-apps/{app.slug}/oauth/sessions",
        headers=_admin_headers(test_token),
        json={
            "authorization_ticket": _external_ticket(
                app.id, app.slug, test_user.id, claim_overrides
            )
        },
    )
    assert response.status_code == expected_status


def _external_ticket(
    app_id: int, slug: str, user_id: int, overrides: dict[str, str | int] | None = None
) -> str:
    key = hmac.digest(
        settings.SECRET_KEY.encode(),
        b"wegent:external-connector-authorization:v1",
        "sha256",
    )
    claims = {
        "aud": "wegent-external-connector-authorization",
        "user_id": user_id,
        "app_id": app_id,
        "slug": slug,
        "exp": int(time.time()) + 600,
        **(overrides or {}),
    }
    return jwt.encode(claims, key, algorithm="HS256")


def test_role_visibility_is_enforced_for_user_catalog(
    test_client: TestClient,
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    test_token: str,
    monkeypatch: pytest.MonkeyPatch,
):
    _create_app(
        test_db,
        test_admin_user,
        slug="public-app",
        name="Public",
        tool_loading_mode="lazy",
        keywords=["tickets", "工单"],
    )
    _create_app(
        test_db,
        test_admin_user,
        slug="admin-app",
        name="Admin only",
        visibility="roles",
        allowed_roles=["admin"],
        auth_type="oauth2",
        tool_allowlist=[],
    )

    response = test_client.get(
        "/api/connector-apps", headers=_admin_headers(test_token)
    )

    assert response.status_code == 200
    assert [item["slug"] for item in response.json()] == ["public-app"]
    assert response.json()[0]["connection"]["status"] == "connected"
    # The settings search relies on real keywords from the user projection.
    assert response.json()[0]["keywords"] == ["tickets", "工单"]
    assert test_user.role != "admin"

    def unexpected_catalog_read(*args, **kwargs):
        pytest.fail("Single-connector authorization loaded the full catalog")

    monkeypatch.setattr(connector_app_service, "list_all_apps", unexpected_catalog_read)
    headers = _admin_headers(test_token)
    hidden = test_client.post(
        "/api/connector-apps/admin-app/oauth/sessions", headers=headers
    )
    public = test_client.post(
        "/api/connector-apps/public-app/oauth/sessions", headers=headers
    )
    assert hidden.status_code == 404
    assert public.status_code == 422


def test_deleting_app_hard_deletes_kind_and_user_connections(
    test_client: TestClient,
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    test_admin_token: str,
):
    app = _create_app(
        test_db,
        test_admin_user,
        slug="disabled-app",
        name="Disabled app",
        tool_allowlist=[],
    )
    connector_connection_service.save_oauth_connection(
        test_db,
        slug=app.slug,
        user_id=test_user.id,
        access_token="user-token",
        refresh_token=None,
        token_type="bearer",
        granted_scopes=[],
        external_account_name="octocat",
        expires_at=None,
    )

    response = test_client.delete(
        f"/api/admin/connector-apps/{app.id}",
        headers=_admin_headers(test_admin_token),
    )

    assert response.status_code == 204
    test_db.expire_all()
    assert test_db.query(Kind).filter(Kind.id == app.id).first() is None
    assert (
        test_db.query(Kind)
        .filter(
            Kind.kind == CONNECTOR_CONNECTION_KIND,
            Kind.name == app.slug,
        )
        .first()
        is None
    )
    recreate_response = test_client.post(
        "/api/admin/connector-apps",
        headers=_admin_headers(test_admin_token),
        json=_app_payload(slug="disabled-app", name="Recreated app"),
    )
    assert recreate_response.status_code == 201
    assert recreate_response.json()["slug"] == "disabled-app"


def test_legacy_authorization_endpoints_stay_removed(
    test_client: TestClient,
    test_db: Session,
    test_admin_user: User,
    test_token: str,
):
    app = _create_app(
        test_db,
        test_admin_user,
        slug="catalog-only",
        name="Catalog only",
        tool_allowlist=[],
    )

    authorize_response = test_client.post(
        f"/api/connector-apps/{app.id}/authorize",
        headers=_admin_headers(test_token),
    )
    credential_response = test_client.put(
        f"/api/connector-apps/{app.id}/credential",
        headers=_admin_headers(test_token),
        json={"token": "user-secret"},
    )
    callback_response = test_client.get(
        "/api/connector-apps/oauth/callback",
        params={"state": "state", "code": "provider-code"},
    )

    assert authorize_response.status_code == 404
    assert credential_response.status_code == 404
    assert callback_response.status_code == 400


def test_admin_can_publish_http_api_as_connector_tools(
    test_client: TestClient,
    test_admin_token: str,
):
    response = test_client.post(
        "/api/admin/connector-apps",
        headers=_admin_headers(test_admin_token),
        json=_app_payload(
            slug="ticket-http",
            name="Ticket HTTP API",
            transport="http",
            mcp_url="https://tickets.example.test/api",
            provider_headers={},
            http_tools=[
                {
                    "name": "get_ticket",
                    "description": "Get one ticket",
                    "method": "GET",
                    "path": "/tickets/{id}",
                    "input_schema": {
                        "type": "object",
                        "properties": {"id": {"type": "string"}},
                        "required": ["id"],
                    },
                    "argument_locations": {"id": "path"},
                    "timeout_seconds": 20,
                }
            ],
            tool_allowlist=["get_ticket"],
        ),
    )

    assert response.status_code == 201
    assert response.json()["transport"] == "http"
    assert response.json()["http_tools"][0]["name"] == "get_ticket"


def test_http_connector_requires_valid_tool_definitions(
    test_client: TestClient,
    test_admin_token: str,
):
    missing_tools = test_client.post(
        "/api/admin/connector-apps",
        headers=_admin_headers(test_admin_token),
        json=_app_payload(
            slug="http-empty",
            transport="http",
            provider_headers={},
        ),
    )
    unsafe_path = test_client.post(
        "/api/admin/connector-apps",
        headers=_admin_headers(test_admin_token),
        json=_app_payload(
            slug="http-unsafe",
            transport="http",
            provider_headers={},
            http_tools=[
                {
                    "name": "escape",
                    "method": "GET",
                    "path": "https://attacker.example.test/steal",
                    "input_schema": {"type": "object", "properties": {}},
                }
            ],
        ),
    )
    unknown_allowlist = test_client.post(
        "/api/admin/connector-apps",
        headers=_admin_headers(test_admin_token),
        json=_app_payload(
            slug="http-unknown-tool",
            transport="http",
            provider_headers={},
            http_tools=[
                {
                    "name": "lookup",
                    "method": "GET",
                    "path": "/lookup",
                    "input_schema": {"type": "object", "properties": {}},
                }
            ],
            tool_allowlist=["missing"],
        ),
    )

    assert missing_tools.status_code == 422
    assert unsafe_path.status_code == 422
    assert unknown_allowlist.status_code == 422


def test_apps_projection_lists_and_reads_callable_connector(
    test_client: TestClient,
    test_db: Session,
    test_admin_user: User,
    test_token: str,
):
    _create_app(
        test_db,
        test_admin_user,
        slug="projection-api",
        name="Projection API",
        description="Projection coverage",
        transport="http",
        mcp_url="https://projection.example.test/api",
        provider_headers={},
        tool_allowlist=["lookup"],
        http_tools=[
            {
                "name": "lookup",
                "description": "Lookup projection data",
                "method": "GET",
                "path": "/lookup",
                "input_schema": {"type": "object", "properties": {}},
            }
        ],
    )

    list_response = test_client.get(
        "/api/apps/list", headers=_admin_headers(test_token)
    )
    read_response = test_client.post(
        "/api/apps/read",
        headers=_admin_headers(test_token),
        json={"app_ids": ["projection-api", "missing"], "include_tools": True},
    )

    assert list_response.status_code == 200
    listed = [
        item for item in list_response.json()["data"] if item["id"] == "projection-api"
    ][0]
    assert listed["is_accessible"] is True
    assert listed["callable"] is True

    assert read_response.status_code == 200
    assert read_response.json()["missing_app_ids"] == ["missing"]
    assert (
        read_response.json()["apps"][0]["tool_summaries"][0]["raw_tool_name"]
        == "lookup"
    )


def test_app_projection_batches_grant_and_registration_queries(
    test_client, test_db, test_admin_user, test_user, test_token, monkeypatch
) -> None:
    monkeypatch.setattr(
        "app.api.endpoints.connector_app_projection._tool_summaries_by_app",
        AsyncMock(return_value={}),
    )
    for slug in ("batch-a", "batch-b"):
        app = _create_app(test_db, test_admin_user, slug=slug, auth_type="oauth2")
        registration = save_registration(
            test_db, app, slug, {"client_id": slug, "resource": app.mcp_url}
        )
        connector_connection_service.save_oauth_connection(
            test_db,
            slug=slug,
            user_id=test_user.id,
            access_token="access",
            refresh_token="refresh",
            token_type="bearer",
            granted_scopes=[],
            external_account_name=None,
            expires_at=None,
            oauth_registration_id=registration["registration_id"],
        )

    queries = []

    def capture(_conn, _cursor, _statement, parameters, _context, _many):
        for kind in (CONNECTOR_CONNECTION_KIND, "ConnectorOAuthRegistration"):
            if kind in parameters:
                queries.append(kind)

    bind = test_db.get_bind()
    event.listen(bind, "before_cursor_execute", capture)
    try:
        for limit in (1, 2):
            queries.clear()
            response = test_client.get(
                "/api/apps/list",
                params={"limit": limit},
                headers=_admin_headers(test_token),
            )
            assert response.status_code == 200
            assert len(response.json()["data"]) == limit
            assert queries == [CONNECTOR_CONNECTION_KIND, "ConnectorOAuthRegistration"]
    finally:
        event.remove(bind, "before_cursor_execute", capture)


@pytest.mark.parametrize(
    ("refresh_token", "valid_registration"),
    [("refresh-token", True), ("refresh-token", False), (None, False)],
)
def test_expired_oauth_connector_remains_visible_but_not_callable(
    test_client: TestClient,
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    test_token: str,
    monkeypatch,
    refresh_token: str | None,
    valid_registration: bool,
):
    app = _create_app(
        test_db,
        test_admin_user,
        slug="expired-oauth",
        name="Expired OAuth",
        auth_type="oauth2",
        tool_allowlist=[],
    )
    registration = save_registration(
        test_db,
        app,
        "expired-oauth",
        {
            "issuer": "https://oauth.example.test",
            "resource": app.mcp_url,
            "token_endpoint": "https://oauth.example.test/token",
            "client_id": "client-id",
        },
    )
    connection = connector_connection_service.save_oauth_connection(
        test_db,
        slug=app.slug,
        user_id=test_user.id,
        access_token="expired-token",
        refresh_token=refresh_token,
        token_type="bearer",
        granted_scopes=["user"],
        external_account_name="dingtalk-user",
        expires_at=datetime.now(timezone.utc).replace(tzinfo=None)
        - timedelta(seconds=1),
        oauth_registration_id=(
            registration["registration_id"] if valid_registration else 999999
        ),
    )
    assert connection is not None

    installed_response = test_client.get(
        "/api/apps/list", headers=_admin_headers(test_token)
    )
    assert installed_response.status_code == 200
    installed = [
        item for item in installed_response.json()["data"] if item["id"] == app.slug
    ][0]
    assert installed["connection"]["status"] == "expired"
    assert installed["callable"] is False

    catalog = test_client.get("/api/connector-apps", headers=_admin_headers(test_token))
    assert catalog.status_code == 200
    listed = next(item for item in catalog.json() if item["slug"] == app.slug)
    assert listed["connection"]["status"] == "expired"
    assert listed["can_refresh"] is valid_registration
    available, pending = connector_app_service.split_by_availability(test_db, test_user)
    assert (app.slug in {entry.slug for entry in available}) is valid_registration
    assert (app.slug in {entry.slug for entry in pending}) is not valid_registration

    if not valid_registration:
        return

    class Response:
        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict:
            return {
                "access_token": "refreshed-token",
                "refresh_token": "next-refresh-token",
                "expires_in": 7200,
                "token_type": "bearer",
            }

    class Client:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        async def post(self, *_args, **_kwargs):
            return Response()

    monkeypatch.setattr(
        "app.services.connector_oauth.create_connector_http_client",
        lambda **_kwargs: Client(),
    )
    # The route is Rust-owned and cannot be exercised through the Python ASGI
    # client. Verify the same refresh boundary; the Rust refresh handler has
    # its own compatibility coverage.
    refreshed = asyncio.run(
        ConnectorOAuthService.refresh_connection(test_db, connection)
    )
    assert refreshed is not None
    assert refreshed.oauth_registration_id == registration["registration_id"]
    assert connector_connection_service.response(refreshed).status == "connected"


def test_apps_projection_rejects_malformed_cursor(
    test_client: TestClient,
    test_token: str,
):
    response = test_client.get(
        "/api/apps/list?cursor=not-a-number", headers=_admin_headers(test_token)
    )

    assert response.status_code == 422
    assert response.json()["detail"] == "cursor must be a numeric offset"


def test_admin_can_register_wegent_sites_mcp_connector(
    test_client: TestClient,
    test_db: Session,
    test_admin_token: str,
):
    response = test_client.post(
        "/api/admin/connector-apps",
        headers=_admin_headers(test_admin_token),
        json=_app_payload(
            slug="wegent-sites",
            name="Wegent Sites",
            description="Create, version, deploy, inspect, and roll back Wegent Sites projects.",
            transport="streamable-http",
            mcp_url="https://sites.example.test/mcp",
            provider_headers={"Authorization": "Bearer mcp-token"},
            tool_allowlist=[],
        ),
    )

    assert response.status_code == 201
    body = response.json()
    assert body["slug"] == "wegent-sites"
    assert body["provider_headers_configured"] is True
    assert body["provider_header_names"] == ["Authorization"]

    app = ConnectorAppService.get_app_by_slug(test_db, "wegent-sites")
    assert app is not None
    assert app.name == "Wegent Sites"
    assert app.transport == "streamable-http"
    assert app.auth_type == "none"
    assert app.mcp_url == "https://sites.example.test/mcp"


@pytest.mark.parametrize("raw_name", ["get_ticket", "members-only__get_ticket"])
def test_admin_can_test_a_connector_app_restricted_to_other_roles(
    test_client: TestClient,
    test_db: Session,
    test_admin_user: User,
    test_admin_token: str,
    monkeypatch,
    raw_name: str,
):
    """Catalog validation must not depend on the admin's own visibility."""
    assert test_admin_user.role != "member"
    app = _create_app(
        test_db,
        test_admin_user,
        slug="members-only",
        name="Members only",
        transport="http",
        mcp_url="https://tickets.example.test/api",
        visibility="roles",
        allowed_roles=["member"],
        http_tools=[
            {
                "name": raw_name,
                "description": "Get one ticket",
                "method": "GET",
                "path": "/tickets/{id}",
                "input_schema": {
                    "type": "object",
                    "properties": {"id": {"type": "string"}},
                    "required": ["id"],
                },
                "argument_locations": {"id": "path"},
                "timeout_seconds": 20,
            }
        ],
        tool_allowlist=[raw_name],
    )

    async def fake_call_http_tool(config, definition, arguments):
        return (([{"type": "text", "text": "ok"}], None, False), 200)

    monkeypatch.setattr(
        ConnectorRuntimeService,
        "_call_http_tool",
        staticmethod(fake_call_http_tool),
    )

    response = test_client.post(
        f"/api/admin/connector-apps/{app.id}/tools/test",
        headers=_admin_headers(test_admin_token),
        json={"name": raw_name, "arguments": {"id": "1"}},
    )

    assert response.status_code == 200
    assert response.json()["is_error"] is False


def test_connector_apps_catalog_accepts_device_key_while_oauth_remains_jwt_only(
    test_client: TestClient,
    test_db: Session,
    test_admin_user: User,
    test_api_key,
):
    raw_key, _ = test_api_key
    _create_app(
        test_db,
        test_admin_user,
        slug="dingtalk_docs",
        name="DingTalk Docs",
        auth_type="oauth2",
        tool_allowlist=[],
    )
    _create_app(
        test_db,
        test_admin_user,
        slug="admin-only",
        name="Admin Only",
        visibility="roles",
        allowed_roles=["admin"],
        tool_allowlist=[],
    )
    headers = _admin_headers(raw_key)

    catalog_response = test_client.get("/api/connector-apps", headers=headers)
    invalid_key_response = test_client.get(
        "/api/connector-apps", headers=_admin_headers("wg-invalid-key")
    )
    oauth_session_response = test_client.post(
        "/api/connector-apps/dingtalk_docs/oauth/sessions", headers=headers
    )
    oauth_poll_response = test_client.get(
        "/api/connector-apps/oauth/sessions/session-1/poll",
        params={"poll_token": "tok"},
        headers=headers,
    )
    disconnect_response = test_client.delete(
        "/api/connector-apps/dingtalk_docs/connection", headers=headers
    )

    assert catalog_response.status_code == 200
    assert [item["slug"] for item in catalog_response.json()] == ["dingtalk_docs"]
    assert catalog_response.json()[0]["auth_type"] == "oauth2"
    assert catalog_response.json()[0]["connection"]["status"] == "disconnected"
    assert invalid_key_response.status_code == 401
    assert invalid_key_response.json()["detail"] == "Invalid or expired API key"
    assert oauth_session_response.status_code == 401
    assert oauth_poll_response.status_code == 401
    assert disconnect_response.status_code == 401
