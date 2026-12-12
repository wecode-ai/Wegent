import json
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, Mock
from urllib.parse import parse_qs

import httpx
import pytest
from fastapi import HTTPException
from redis.exceptions import ConnectionError as RedisConnectionError
from sqlalchemy.orm import Session

from app.core.distributed_lock import distributed_lock
from app.models.user import User
from app.schemas.connector import ConnectorAppUpdate, ConnectorAppWrite
from app.services import connector_oauth_registrations as registrations
from app.services.connector_apps import connector_app_service
from app.services.connector_connections import connector_connection_service
from app.services.connector_oauth import ConnectorOAuthService
from app.services.connector_runtime import ConnectorRuntimeService
from shared.utils.crypto import encrypt_sensitive_data


@pytest.mark.asyncio
@pytest.mark.parametrize("bound", [False, True])
async def test_dynamic_connection_refreshes_with_pkce_client_and_resource(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    bound: bool,
) -> None:
    """Dynamic connector refreshes use the DCR client and RFC 8707 resource."""
    app = connector_app_service.create_app(
        test_db,
        ConnectorAppWrite.model_validate(
            {
                "slug": "weibo-design",
                "name": "Weibo Design",
                "mcp_url": "https://fig.example.test/mcp",
                "auth_type": "oauth2",
                "oauth_scope": "figma:mcp",
            }
        ),
        test_user,
    )
    client_data = {
        "issuer": "https://fig.example.test",
        "resource": "https://fig.example.test/mcp",
        "token_endpoint": "https://fig.example.test/token",
        "client_id": "fig-client",
        "redirect_uri": "https://prod.example.test/callback",
    }
    client = registrations.save_registration(test_db, app, "original", client_data)
    registrations.save_registration(
        test_db,
        app,
        "replacement",
        {
            **client_data,
            "client_id": "replacement",
            "redirect_uri": "https://prod.example.test/callback",
        },
    )
    registrations.mark_registered(app)
    test_db.commit()

    connection = connector_connection_service.save_oauth_connection(
        test_db,
        slug="weibo-design",
        user_id=test_user.id,
        access_token="expired",
        refresh_token="refresh",
        token_type="bearer",
        granted_scopes=["figma:mcp"],
        external_account_name=None,
        expires_at=datetime.now(timezone.utc).replace(tzinfo=None)
        - timedelta(seconds=1),
        oauth_registration_id=client["registration_id"] if bound else None,
    )
    if not bound:
        app = connector_app_service.get_app(test_db, app.id)
        assert not connector_app_service.user_responses(test_db, test_user, [app])[
            0
        ].can_refresh
        assert (
            await ConnectorOAuthService.refresh_connection(test_db, connection) is None
        )
        return

    captured = {}

    def handle(request: httpx.Request) -> httpx.Response:
        captured["url"] = str(request.url)
        captured["data"] = {
            key: values[0] for key, values in parse_qs(request.content.decode()).items()
        }
        return httpx.Response(
            200,
            json={
                "access_token": "refreshed",
                "refresh_token": f"next-{captured['data']['refresh_token']}",
                "expires_in": 3600,
                "token_type": "bearer",
                "scope": "figma:mcp",
            },
        )

    import app.services.connector_oauth as service

    monkeypatch.setattr(
        service,
        "create_connector_http_client",
        lambda **kwargs: httpx.AsyncClient(
            transport=httpx.MockTransport(handle), **kwargs
        ),
    )
    release = Mock(wraps=service.refresh_lease.release)
    monkeypatch.setattr(service.refresh_lease, "release", release)

    refreshed = await ConnectorOAuthService.refresh_connection(test_db, connection)

    assert refreshed is not None
    assert refreshed.access_token() == "refreshed"
    assert refreshed.oauth_registration_id == client["registration_id"]
    assert captured["url"] == "https://fig.example.test/token"
    assert captured["data"]["client_id"] == "fig-client"
    assert captured["data"]["resource"] == "https://fig.example.test/mcp"
    assert captured["data"]["refresh_token"] == "refresh"

    renewed_again = await ConnectorOAuthService.refresh_connection(test_db, refreshed)
    assert renewed_again is not None
    assert captured["data"]["client_id"] == "fig-client"
    assert captured["data"]["refresh_token"] == "next-refresh"
    assert renewed_again.refresh_token() == "next-next-refresh"
    assert renewed_again.oauth_registration_id == client["registration_id"]
    assert "oauthRefreshOwner" not in renewed_again.row.json["spec"]
    release.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("state", "expected"),
    [
        ("valid", "connected"),
        ("expired", "expired"),
        ("unknown_expiry", "expired"),
        ("invalid_binding", "expired"),
        ("revoked", "expired"),
        ("client_cleared", "expired"),
        ("disconnected", "disconnected"),
    ],
)
async def test_legacy_access_matches_settings_and_never_exchanges_the_refresh_token(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    state: str,
    expected: str,
) -> None:
    app = connector_app_service.create_app(
        test_db,
        ConnectorAppWrite(
            slug="legacy-connector",
            name="Legacy Connector",
            mcp_url="https://legacy.example.test/mcp",
            auth_type="oauth2",
        ),
        test_user,
    )
    app.row.json = {
        **app.row.json,
        "spec": {
            **app.row.json["spec"],
            "oauthClientEncrypted": encrypt_sensitive_data('{"client_id":"legacy"}'),
        },
    }
    test_db.commit()
    app = connector_app_service.get_app(test_db, app.id)
    expires_at = datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(
        hours=-1 if state == "expired" else 1
    )
    grant = connector_connection_service.save_oauth_connection(
        test_db,
        slug=app.slug,
        user_id=test_user.id,
        access_token="legacy-access",
        refresh_token="legacy-refresh",
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=None if state == "unknown_expiry" else expires_at,
        oauth_registration_id=999_999 if state == "invalid_binding" else None,
    )
    assert grant is not None
    if state == "revoked":
        connector_connection_service.reject_credential_if_current(
            test_db,
            connection=grant,
            expected_access_token_encrypted=grant.access_token_encrypted,
        )
    if state == "client_cleared":
        app = connector_app_service.update_app(
            test_db, app, ConnectorAppUpdate(clear_oauth_client=True)
        )
    if state == "disconnected":
        connector_connection_service.disconnect(
            test_db, slug=app.slug, user_id=test_user.id
        )

    exchange = AsyncMock()
    monkeypatch.setattr(ConnectorOAuthService, "_exchange_refresh", exchange)
    view = connector_app_service.user_responses(test_db, test_user, [app])[0]
    assert view.connection.status == expected
    assert not view.can_refresh
    if expected == "connected":
        config, _ = await ConnectorRuntimeService._server_config(
            test_db, app, test_user
        )
        assert config["headers"]["Authorization"] == "Bearer legacy-access"
    else:
        with pytest.raises(HTTPException, match="requires authorization") as error:
            await ConnectorRuntimeService._server_config(test_db, app, test_user)
        assert error.value.status_code == 401
    exchange.assert_not_awaited()


@pytest.mark.asyncio
async def test_new_registrations_are_reused_per_callback_without_importing_legacy(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Even a matching legacy client must give way to a new environment registration."""
    app = connector_app_service.create_app(
        test_db,
        ConnectorAppWrite.model_validate(
            {
                "slug": "weibo-design",
                "name": "Weibo Design",
                "mcp_url": "https://fig.example.test/mcp",
                "auth_type": "oauth2",
            }
        ),
        test_user,
    )
    spec = dict(app.row.json["spec"])
    spec["oauthClientEncrypted"] = encrypt_sensitive_data(
        json.dumps(
            {
                "issuer": "https://fig.example.test",
                "resource": "https://fig.example.test/mcp",
                "token_endpoint": "https://fig.example.test/token",
                "registration_endpoint": "https://fig.example.test/register",
                "redirect_uri": "http://localhost:8000/api/connector-apps/oauth/callback",
                "client_id": "old-client",
            }
        )
    )
    app.row.json = {**app.row.json, "spec": spec}
    test_db.commit()

    redirect_uri = "https://wegent.example.test/api/connector-apps/oauth/callback"
    monkeypatch.setattr(
        "app.services.connector_oauth.settings.CONNECTOR_OAUTH_REDIRECT_URI",
        redirect_uri,
    )
    registrations_sent = []
    http_client = httpx.AsyncClient

    class RegistrationResponse:
        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict:
            return {"client_id": f"new-client-{len(registrations_sent)}"}

    class RegistrationClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        async def post(self, _url: str, **kwargs):
            registrations_sent.append(kwargs["json"]["redirect_uris"])
            return RegistrationResponse()

    monkeypatch.setattr(
        "app.services.connector_oauth.httpx.AsyncClient",
        lambda **_kwargs: RegistrationClient(),
    )

    metadata = {
        "issuer": "https://fig.example.test",
        "resource": "https://fig.example.test/mcp",
        "authorization_endpoint": "https://fig.example.test/authorize",
        "token_endpoint": "https://fig.example.test/token",
        "registration_endpoint": "https://fig.example.test/register",
    }
    lock = AsyncMock()
    lock_redis = Mock(lock=Mock(return_value=lock))
    lock.acquire.side_effect = RedisConnectionError("unavailable")
    monkeypatch.setattr(distributed_lock, "_async_redis_client", lock_redis)
    with pytest.raises(HTTPException) as unavailable:
        await registrations.dynamic_client(test_db, app, metadata)
    assert unavailable.value.status_code == 503
    assert not registrations_sent
    lock.acquire.side_effect = None
    lock.acquire.return_value = True
    preview = await registrations.dynamic_client(test_db, app, metadata)
    assert preview["client_id"] == "new-client-1"
    monkeypatch.setattr(
        "app.services.connector_oauth.settings.CONNECTOR_OAUTH_REDIRECT_URI",
        "http://localhost:8000/api/connector-apps/oauth/callback",
    )
    prod = await registrations.dynamic_client(test_db, app, metadata)
    assert prod["client_id"] == "new-client-2"
    assert prod["registration_id"] != preview["registration_id"]
    assert (
        await registrations.dynamic_client(
            test_db, app, metadata, preferred=prod["registration_id"]
        )
        == prod
    )
    monkeypatch.setattr(
        "app.services.connector_oauth.settings.CONNECTOR_OAUTH_REDIRECT_URI",
        redirect_uri,
    )
    assert (
        await registrations.dynamic_client(
            test_db, app, metadata, preferred=prod["registration_id"]
        )
        == preview
    )
    assert registrations_sent == [
        [redirect_uri],
        ["http://localhost:8000/api/connector-apps/oauth/callback"],
    ]

    grant = connector_connection_service.save_oauth_connection(
        test_db,
        slug=app.slug,
        user_id=test_user.id,
        access_token="prod-access",
        refresh_token="prod-refresh",
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=datetime.now(timezone.utc).replace(tzinfo=None)
        - timedelta(seconds=1),
        oauth_registration_id=prod["registration_id"],
    )

    def refresh(request: httpx.Request) -> httpx.Response:
        assert parse_qs(request.content.decode()) == {
            "grant_type": ["refresh_token"],
            "client_id": [prod["client_id"]],
            "refresh_token": ["prod-refresh"],
            "resource": [app.mcp_url],
        }
        return httpx.Response(200, json={"access_token": "renewed"})

    monkeypatch.setattr(
        "app.services.connector_oauth.create_connector_http_client",
        lambda **kwargs: http_client(transport=httpx.MockTransport(refresh), **kwargs),
    )
    renewed = await ConnectorOAuthService.refresh_connection(test_db, grant)
    assert renewed.access_token() == "renewed"
    assert renewed.oauth_registration_id == prod["registration_id"]


@pytest.mark.asyncio
@pytest.mark.parametrize("change_scope", [False, True])
async def test_dynamic_client_waits_for_another_instance_registration(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    change_scope: bool,
) -> None:
    """A competing instance reads the shared registration instead of re-registering."""
    app = connector_app_service.create_app(
        test_db,
        ConnectorAppWrite.model_validate(
            {
                "slug": "weibo-design",
                "name": "Weibo Design",
                "mcp_url": "https://fig.example.test/mcp",
                "auth_type": "oauth2",
            }
        ),
        test_user,
    )
    client_data = {
        "issuer": "https://fig.example.test",
        "resource": "https://fig.example.test/mcp",
        "token_endpoint": "https://fig.example.test/token",
        "redirect_uri": "http://localhost:8000/api/connector-apps/oauth/callback",
        "client_id": "shared-client",
    }

    published = False

    @asynccontextmanager
    async def not_acquired(*_args, **_kwargs):
        yield False

    async def publish_while_waiting(_delay):
        nonlocal published
        assert not test_db.in_transaction()
        if not published:
            redirect = client_data["redirect_uri"]
            key = registrations.registration_key(app, client_data, redirect)
            registrations.save_registration(test_db, app, key, client_data)
            if change_scope:
                updated = connector_app_service.update_app(
                    test_db, app, ConnectorAppUpdate(oauth_scope="mcp.read")
                )
                key = registrations.registration_key(updated, client_data, redirect)
                registrations.save_registration(
                    test_db, updated, key, {**client_data, "client_id": "current-scope"}
                )
            registrations.mark_registered(app)
            test_db.commit()
            published = True

    monkeypatch.setattr(
        "app.services.connector_oauth_registrations.distributed_lock.acquire_watchdog_context_async",
        not_acquired,
    )
    monkeypatch.setattr(registrations.asyncio, "sleep", publish_while_waiting)

    client = await registrations.dynamic_client(
        test_db,
        app=app,
        metadata={
            "issuer": "https://fig.example.test",
            "resource": "https://fig.example.test/mcp",
            "authorization_endpoint": "https://fig.example.test/authorize",
            "token_endpoint": "https://fig.example.test/token",
            "registration_endpoint": "https://fig.example.test/register",
        },
    )

    assert client["client_id"] == ("current-scope" if change_scope else "shared-client")
