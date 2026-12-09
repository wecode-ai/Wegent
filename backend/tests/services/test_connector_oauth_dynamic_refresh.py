import json
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from redis.exceptions import ConnectionError as RedisConnectionError
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.distributed_lock import distributed_lock
from app.models.user import User
from app.schemas.connector import ConnectorAppUpdate, ConnectorAppWrite
from app.services import connector_oauth_registrations as registrations
from app.services.connector_apps import connector_app_service
from app.services.connector_connections import connector_connection_service
from app.services.connector_oauth import ConnectorOAuthService
from shared.utils.crypto import encrypt_sensitive_data


@pytest.mark.asyncio
@pytest.mark.parametrize("legacy", [False, True])
async def test_dynamic_connection_refreshes_with_pkce_client_and_resource(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    legacy: bool,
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
    if legacy:
        redirect = client_data["redirect_uri"]
        monkeypatch.setattr(settings, "CONNECTOR_OAUTH_LEGACY_REDIRECT_URI", redirect)
        monkeypatch.setattr(settings, "CONNECTOR_OAUTH_LEGACY_SLUGS", app.slug)
        app.row.json = {
            **app.row.json,
            "spec": {
                **app.row.json["spec"],
                "oauthClientEncrypted": encrypt_sensitive_data(json.dumps(client_data)),
            },
        }
        test_db.commit()
        client = registrations.freeze_legacy_client(test_db, app, redirect)
        assert client is not None
    else:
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
        oauth_registration_id=None if legacy else client["registration_id"],
    )
    if legacy:
        app = connector_app_service.get_app(test_db, app.id)
        assert connector_app_service.user_response(test_db, app, test_user).can_refresh
        eligible, _ = connector_app_service.split_by_availability(test_db, test_user)
        assert app.slug in {entry.slug for entry in eligible}

    captured = {}

    class Response:
        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict:
            return {
                "access_token": "refreshed",
                "refresh_token": "next-refresh",
                "expires_in": 3600,
                "token_type": "bearer",
                "scope": "figma:mcp",
            }

    class Client:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        async def post(self, url: str, **kwargs):
            captured["url"] = url
            captured["data"] = kwargs["data"]
            return Response()

    import app.services.connector_oauth as service

    monkeypatch.setattr(
        service.httpx,
        "AsyncClient",
        lambda **_kwargs: Client(),
    )

    refreshed = await ConnectorOAuthService.refresh_connection(test_db, connection)

    assert refreshed is not None
    assert refreshed.access_token() == "refreshed"
    assert refreshed.oauth_registration_id == client["registration_id"]
    assert captured["url"] == "https://fig.example.test/token"
    assert captured["data"]["client_id"] == "fig-client"
    assert captured["data"]["resource"] == "https://fig.example.test/mcp"
    if legacy:
        app.row.json = {
            **app.row.json,
            "spec": {
                **app.row.json["spec"],
                "oauthClientEncrypted": encrypt_sensitive_data(
                    json.dumps({**client_data, "client_id": "changed-by-legacy"})
                ),
            },
        }
        test_db.commit()
        captured.clear()
        assert (
            await ConnectorOAuthService.refresh_connection(test_db, refreshed) is None
        )
        assert not captured
        assert (
            connector_connection_service.get(
                test_db, slug=app.slug, user_id=test_user.id
            ).refresh_token()
            == "next-refresh"
        )


@pytest.mark.asyncio
async def test_dynamic_client_reregisters_when_redirect_uri_changes(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Deploying a new public callback URL must not reuse a localhost DCR client."""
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

    class RegistrationResponse:
        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict:
            return {"client_id": "new-client"}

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
    lock_redis = AsyncMock()
    lock_redis.set.side_effect = RedisConnectionError("unavailable")
    monkeypatch.setattr(distributed_lock, "_async_redis_client", lock_redis)
    with pytest.raises(HTTPException) as unavailable:
        await registrations.dynamic_client(test_db, app, metadata)
    assert unavailable.value.status_code == 503
    assert not registrations_sent
    lock_redis.set.side_effect = None
    lock_redis.set.return_value = True
    preview = await registrations.dynamic_client(test_db, app, metadata)
    assert preview["client_id"] == "new-client"
    monkeypatch.setattr(
        "app.services.connector_oauth.settings.CONNECTOR_OAUTH_REDIRECT_URI",
        "http://localhost:8000/api/connector-apps/oauth/callback",
    )
    prod = await registrations.dynamic_client(test_db, app, metadata)
    assert prod["client_id"] == "old-client"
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
    assert registrations_sent == [[redirect_uri]]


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
        nonlocal published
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
        yield False

    monkeypatch.setattr(
        "app.services.connector_oauth_registrations.distributed_lock.acquire_watchdog_context_async",
        not_acquired,
    )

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
