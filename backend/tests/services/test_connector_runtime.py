# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import builtins
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from fastapi import HTTPException
from sqlalchemy import event
from sqlalchemy.orm import Session

from app.models.user import User
from app.schemas.connector import ConnectorAppUpdate, ConnectorAppWrite
from app.services import connector_oauth_registrations as registrations
from app.services.connector_apps import (
    CONNECTOR_CONNECT_RETRIES,
    _encrypt_json,
    connector_app_service,
)
from app.services.connector_connections import connector_connection_service
from app.services.connector_runtime import ConnectorDiscovery, ConnectorRuntimeService


def _discovery_mock(tools: list) -> AsyncMock:
    async def discover(db: Session, app, user: User) -> ConnectorDiscovery:
        connection = connector_connection_service.get(
            db, slug=app.slug, user_id=user.id
        )
        return ConnectorDiscovery(tools, connection)

    return AsyncMock(side_effect=discover)


def _exception_group(message: str, exception: BaseException) -> BaseException:
    """Build a real exception group on Python 3.10 through 3.13."""
    factory = getattr(builtins, "ExceptionGroup", None)
    if factory is None:  # pragma: no cover - Python 3.10 backport
        from exceptiongroup import ExceptionGroup as factory
    return factory(message, [exception])


def _app(**overrides):
    defaults = {
        "id": 1,
        "slug": "app",
        "name": "App",
        "description": "",
        "enabled": True,
        "visibility": "all",
        "allowed_roles": [],
        "auth_type": "none",
        "transport": "streamable-http",
        "mcp_url": "https://mcp.example.test/app",
        "tool_loading_mode": "static",
        "provider_headers_encrypted": None,
        "forward_user_context_headers": False,
        "tool_allowlist": [],
        "http_tools": [],
    }
    defaults.update(overrides)
    return SimpleNamespace(**defaults)


def _create_app(
    db: Session,
    admin: User,
    *,
    slug: str,
    name: str,
    transport: str = "streamable-http",
    tool_allowlist: list[str] | None = None,
    http_tools: list[dict] | None = None,
    auth_type: str = "none",
    forward_user_context_headers: bool = False,
    tool_loading_mode: str = "static",
):
    return connector_app_service.create_app(
        db,
        ConnectorAppWrite(
            slug=slug,
            name=name,
            transport=transport,
            mcp_url=f"https://mcp.example.test/{slug}",
            tool_allowlist=tool_allowlist or [],
            http_tools=http_tools or [],
            auth_type=auth_type,
            forward_user_context_headers=forward_user_context_headers,
            tool_loading_mode=tool_loading_mode,
        ),
        admin,
    )


def _registration_id(db: Session, slug: str) -> int:
    app = connector_app_service.get_app_by_slug(db, slug)
    assert app is not None
    return registrations.save_registration(
        db, app, slug, {"client_id": slug, "resource": app.mcp_url}
    )["registration_id"]


def test_json_safe_serializes_model_values() -> None:
    class Result:
        def model_dump(self, mode: str, by_alias: bool, exclude_none: bool):
            assert mode == "json"
            assert by_alias is True
            assert exclude_none is True
            return {"items": (1, "two")}

    assert ConnectorRuntimeService._json_safe(Result()) == {"items": [1, "two"]}


@pytest.mark.parametrize(
    ("message", "expected"),
    [
        (
            "ConnectError: [SSL: CERTIFICATE_VERIFY_FAILED] self-signed certificate",
            "Connector upstream TLS certificate verification failed",
        ),
        (
            "ConnectTimeout: upstream did not respond",
            "Connector upstream request timed out",
        ),
        (
            "ConnectError: All connection attempts failed",
            "Connector upstream connection failed",
        ),
        ("RuntimeError: boom", "Connector tool execution failed"),
    ],
)
def test_tool_failure_detail_describes_upstream_failure(
    message: str, expected: str
) -> None:
    assert (
        ConnectorRuntimeService._tool_failure_detail(RuntimeError(message)) == expected
    )


@pytest.mark.asyncio
async def test_lists_only_allowlisted_tools_with_connector_namespace(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _create_app(
        test_db,
        test_admin_user,
        slug="crm",
        name="CRM",
        tool_allowlist=["search"],
    )

    class Tool:
        name = "search"
        title = "Search"
        description = "Search CRM"
        inputSchema = {"type": "object", "properties": {}}
        annotations = {"readOnlyHint": True}

    upstream_tools = _discovery_mock([Tool()])
    monkeypatch.setattr(ConnectorRuntimeService, "_upstream_tools", upstream_tools)

    tools = await ConnectorRuntimeService.list_tools(test_db, test_user)

    assert [tool.name for tool in tools] == ["crm__search"]
    assert tools[0].annotations == {"readOnlyHint": True}
    assert upstream_tools.await_args.args[0] is test_db
    assert upstream_tools.await_args.args[1].slug == "crm"
    assert upstream_tools.await_args.args[2] is test_user


@pytest.mark.asyncio
async def test_list_tools_filters_to_scoped_app(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _create_app(test_db, test_admin_user, slug="crm", name="CRM")
    _create_app(test_db, test_admin_user, slug="docs", name="Docs")

    class Tool:
        name = "search"
        title = "Search"
        description = "Search records"
        inputSchema = {"type": "object", "properties": {}}
        annotations = None

    upstream_tools = _discovery_mock([Tool()])
    monkeypatch.setattr(ConnectorRuntimeService, "_upstream_tools", upstream_tools)

    tools = await ConnectorRuntimeService.list_tools(test_db, test_user, app_slug="crm")

    assert [tool.name for tool in tools] == ["crm__search"]
    assert upstream_tools.await_count == 1
    assert upstream_tools.await_args.args[1].slug == "crm"


@pytest.mark.asyncio
async def test_lazy_apps_are_hidden_from_the_unscoped_surface(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _create_app(
        test_db,
        test_admin_user,
        slug="lazy",
        name="Lazy",
        tool_loading_mode="lazy",
    )

    class Tool:
        name = "search"
        title = "Search"
        description = "Search records"
        inputSchema = {"type": "object", "properties": {}}
        annotations = None

    upstream_tools = _discovery_mock([Tool()])
    monkeypatch.setattr(ConnectorRuntimeService, "_upstream_tools", upstream_tools)

    assert await ConnectorRuntimeService.list_tools(test_db, test_user) == []
    scoped = await ConnectorRuntimeService.list_tools(
        test_db, test_user, app_slug="lazy"
    )
    assert [tool.name for tool in scoped] == ["lazy__search"]


@pytest.mark.asyncio
async def test_expired_grant_stays_connected_while_it_can_be_refreshed(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
) -> None:
    """A refreshable grant keeps its tools instead of asking to re-authorize."""
    _create_app(
        test_db,
        test_admin_user,
        slug="refreshable",
        name="Refreshable",
        auth_type="oauth2",
    )
    _create_app(test_db, test_admin_user, slug="dead", name="Dead", auth_type="oauth2")
    expired = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(seconds=1)
    connector_connection_service.save_oauth_connection(
        test_db,
        slug="refreshable",
        user_id=test_user.id,
        access_token="stale",
        refresh_token="refresh-me",
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=expired,
        oauth_registration_id=_registration_id(test_db, "refreshable"),
    )
    connector_connection_service.save_oauth_connection(
        test_db,
        slug="dead",
        user_id=test_user.id,
        access_token="stale",
        refresh_token=None,
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=expired,
    )
    connector_connection_service.save_oauth_connection(
        test_db,
        slug="removed-app",
        user_id=test_user.id,
        access_token="previous-grant",
        refresh_token="previous-refresh",
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=expired,
    )

    apps, connections = ConnectorRuntimeService._connected_apps(test_db, test_user)

    assert [app.slug for app in apps] == ["refreshable"]
    assert set(connections) == {"refreshable", "dead"}
    assert connector_connection_service.is_usable(connections["dead"]) is False
    scoped_apps, scoped_connections = ConnectorRuntimeService._connected_apps(
        test_db, test_user, app_slug="refreshable"
    )
    assert [app.slug for app in scoped_apps] == ["refreshable"]
    assert set(scoped_connections) == {"refreshable"}


@pytest.mark.asyncio
async def test_tool_discovery_caches_last_known_tools_on_the_connection(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app = _create_app(
        test_db,
        test_admin_user,
        slug="expired-oauth",
        name="Expired OAuth",
        auth_type="oauth2",
    )
    connector_connection_service.save_oauth_connection(
        test_db,
        slug=app.slug,
        user_id=test_user.id,
        access_token="access-token",
        refresh_token=None,
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=None,
        oauth_registration_id=_registration_id(test_db, app.slug),
    )

    class Tool:
        name = "search"
        title = "Search"
        description = "Search records"
        inputSchema = {"type": "object", "properties": {}}
        annotations = None

    monkeypatch.setattr(
        ConnectorRuntimeService,
        "_connected_apps",
        lambda _db, _user: ([app], {}),
    )
    monkeypatch.setattr(
        ConnectorRuntimeService,
        "_upstream_tools",
        _discovery_mock([Tool()]),
    )

    tools = await ConnectorRuntimeService.list_tools(test_db, test_user)

    assert [tool.name for tool in tools] == ["expired-oauth__search"]
    stored = connector_connection_service.get(
        test_db, slug=app.slug, user_id=test_user.id
    )
    assert stored is not None
    assert stored.tool_summaries == [
        {
            "name": "expired-oauth__search",
            "title": "Search",
            "description": "Search records",
            "rawToolName": "search",
            "inputSchema": {"type": "object", "properties": {}},
        }
    ]

    connector_connection_service.disconnect(
        test_db, slug=app.slug, user_id=test_user.id
    )
    disconnected = connector_connection_service.get(
        test_db, slug=app.slug, user_id=test_user.id
    )
    assert disconnected is None


@pytest.mark.asyncio
async def test_fresh_tool_cache_skips_upstream_discovery(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app = _create_app(
        test_db, test_admin_user, slug="cached", name="Cached", auth_type="oauth2"
    )
    connection = connector_connection_service.save_oauth_connection(
        test_db,
        slug="cached",
        user_id=test_user.id,
        access_token="token",
        refresh_token=None,
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=None,
        oauth_registration_id=_registration_id(test_db, "cached"),
    )
    connector_connection_service.save_tool_summaries(
        test_db,
        connection,
        [
            {
                "name": "cached__search",
                "title": "Search",
                "description": "Cached tool",
                "rawToolName": "search",
                "inputSchema": {
                    "type": "object",
                    "properties": {"q": {"type": "string"}},
                },
            }
        ],
    )

    async def unexpected(*_args, **_kwargs):
        raise AssertionError("fresh cache must not hit the upstream")

    monkeypatch.setattr(ConnectorRuntimeService, "_upstream_tools", unexpected)

    tools = await ConnectorRuntimeService.list_tools(test_db, test_user)

    assert [tool.name for tool in tools] == ["cached__search"]
    assert tools[0].input_schema["properties"]["q"]["type"] == "string"
    assert app.slug == "cached"


@pytest.mark.asyncio
async def test_stale_tool_cache_rediscovers(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _create_app(
        test_db, test_admin_user, slug="stale", name="Stale", auth_type="oauth2"
    )
    connection = connector_connection_service.save_oauth_connection(
        test_db,
        slug="stale",
        user_id=test_user.id,
        access_token="token",
        refresh_token=None,
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=None,
        oauth_registration_id=_registration_id(test_db, "stale"),
    )
    connector_connection_service.save_tool_summaries(
        test_db, connection, [{"name": "stale__old", "rawToolName": "old"}]
    )
    payload = dict(connection.row.json)
    payload["spec"] = {
        **payload["spec"],
        "toolsDiscoveredAt": "2020-01-01T00:00:00+00:00",
    }
    connection.row.json = payload
    test_db.commit()

    class Tool:
        name = "fresh"
        title = "Fresh"
        description = ""
        inputSchema = {"type": "object", "properties": {}}
        annotations = None

    monkeypatch.setattr(
        ConnectorRuntimeService,
        "_upstream_tools",
        _discovery_mock([Tool()]),
    )

    tools = await ConnectorRuntimeService.list_tools(test_db, test_user)

    assert [tool.name for tool in tools] == ["stale__fresh"]


@pytest.mark.asyncio
async def test_tool_call_skips_listing_for_a_known_cached_tool(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _create_app(
        test_db, test_admin_user, slug="known", name="Known", auth_type="oauth2"
    )
    connection = connector_connection_service.save_oauth_connection(
        test_db,
        slug="known",
        user_id=test_user.id,
        access_token="token",
        refresh_token=None,
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=None,
        oauth_registration_id=_registration_id(test_db, "known"),
    )
    connector_connection_service.save_tool_summaries(
        test_db, connection, [{"name": "known__search", "rawToolName": "search"}]
    )
    session = SimpleNamespace(
        list_tools=AsyncMock(side_effect=AssertionError("must not list tools")),
        call_tool=AsyncMock(
            return_value=SimpleNamespace(
                content=[], structuredContent=None, isError=False
            )
        ),
    )

    @asynccontextmanager
    async def fake_session(_: dict):
        yield session

    monkeypatch.setattr(ConnectorRuntimeService, "_mcp_session", fake_session)

    read_catalog = Mock(side_effect=AssertionError("must not read the app catalog"))
    monkeypatch.setattr(
        type(connector_app_service), "list_all_apps", staticmethod(read_catalog)
    )

    await ConnectorRuntimeService.call_tool(test_db, test_user, "known__search", {})

    session.call_tool.assert_awaited_once_with("search", {})


@pytest.mark.asyncio
@pytest.mark.parametrize("enabled", [True, False])
async def test_exact_connector_call_hides_disabled_or_role_restricted_app(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    enabled: bool,
) -> None:
    assert test_user.role != "admin"
    connector_app_service.create_app(
        test_db,
        ConnectorAppWrite(
            slug="restricted",
            name="Restricted",
            mcp_url="https://mcp.example.test/restricted",
            enabled=enabled,
            visibility="roles" if enabled else "all",
            allowed_roles=["admin"] if enabled else [],
        ),
        test_admin_user,
    )

    with pytest.raises(HTTPException) as exc_info:
        await ConnectorRuntimeService.call_tool(
            test_db, test_user, "restricted__search", {}
        )

    assert exc_info.value.status_code == 404


def test_coerces_scalar_arguments_to_declared_schema_types() -> None:
    schema = {
        "type": "object",
        "properties": {
            "size": {"type": "string"},
            "cursor": {"type": "string"},
            "limit": {"type": "integer"},
            "score": {"type": "number"},
            "active": {"type": "boolean"},
            "tags": {"type": "array"},
        },
    }

    assert ConnectorRuntimeService._coerce_arguments_to_schema(
        schema,
        {
            "size": 20,
            "cursor": 0,
            "limit": "5",
            "score": "1.5",
            "active": "true",
            "tags": [1],
            "unknown": 7,
        },
    ) == {
        "size": "20",
        "cursor": "0",
        "limit": 5,
        "score": 1.5,
        "active": True,
        "tags": [1],
        "unknown": 7,
    }


@pytest.mark.asyncio
async def test_call_tool_coerces_arguments_using_the_cached_schema(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _create_app(test_db, test_admin_user, slug="todo", name="Todo", auth_type="oauth2")
    connection = connector_connection_service.save_oauth_connection(
        test_db,
        slug="todo",
        user_id=test_user.id,
        access_token="token",
        refresh_token=None,
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=None,
        oauth_registration_id=_registration_id(test_db, "todo"),
    )
    connector_connection_service.save_tool_summaries(
        test_db,
        connection,
        [
            {
                "name": "todo__get_user_todos_in_current_org",
                "rawToolName": "get_user_todos_in_current_org",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "cursor": {"type": "string"},
                        "size": {"type": "string"},
                    },
                },
            }
        ],
    )
    session = SimpleNamespace(
        list_tools=AsyncMock(side_effect=AssertionError("must not list tools")),
        call_tool=AsyncMock(
            return_value=SimpleNamespace(
                content=[], structuredContent=None, isError=False
            )
        ),
    )

    @asynccontextmanager
    async def fake_session(_: dict):
        yield session

    monkeypatch.setattr(ConnectorRuntimeService, "_mcp_session", fake_session)

    await ConnectorRuntimeService.call_tool(
        test_db,
        test_user,
        "todo__get_user_todos_in_current_org",
        {"cursor": 0, "size": 20},
    )

    session.call_tool.assert_awaited_once_with(
        "get_user_todos_in_current_org", {"cursor": "0", "size": "20"}
    )


@pytest.mark.asyncio
async def test_discovery_failure_records_a_retryable_upstream_error(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _create_app(
        test_db, test_admin_user, slug="flaky", name="Flaky", auth_type="oauth2"
    )
    connector_connection_service.save_oauth_connection(
        test_db,
        slug="flaky",
        user_id=test_user.id,
        access_token="token",
        refresh_token=None,
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=None,
        oauth_registration_id=_registration_id(test_db, "flaky"),
    )
    monkeypatch.setattr(
        ConnectorRuntimeService,
        "_upstream_tools",
        AsyncMock(side_effect=HTTPException(502, "upstream unavailable")),
    )

    tools = await ConnectorRuntimeService.list_tools(test_db, test_user)

    assert tools == []
    connection = connector_connection_service.get(
        test_db, slug="flaky", user_id=test_user.id
    )
    assert connection is not None
    # Authorization is intact: only the upstream failed.
    assert connection.status == "connected"
    assert connection.last_error and "502" in connection.last_error
    response = connector_connection_service.response(connection)
    assert response.status == "connected"
    assert response.last_error


@pytest.mark.asyncio
async def test_successful_discovery_clears_the_previous_error(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _create_app(
        test_db, test_admin_user, slug="recovered", name="Recovered", auth_type="oauth2"
    )
    connection = connector_connection_service.save_oauth_connection(
        test_db,
        slug="recovered",
        user_id=test_user.id,
        access_token="token",
        refresh_token=None,
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=None,
        oauth_registration_id=_registration_id(test_db, "recovered"),
    )
    connector_connection_service.record_tool_error(test_db, connection, "boom")

    class Tool:
        name = "search"
        title = "Search"
        description = ""
        inputSchema = {"type": "object", "properties": {}}
        annotations = None

    monkeypatch.setattr(
        ConnectorRuntimeService,
        "_upstream_tools",
        _discovery_mock([Tool()]),
    )

    await ConnectorRuntimeService.list_tools(test_db, test_user)

    refreshed = connector_connection_service.get(
        test_db, slug="recovered", user_id=test_user.id
    )
    assert refreshed is not None
    assert refreshed.last_error is None


@pytest.mark.asyncio
async def test_same_tool_set_refreshes_the_cache_and_clears_the_error(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A successful re-discovery refreshes freshness even without tool changes."""
    _create_app(
        test_db, test_admin_user, slug="stable", name="Stable", auth_type="oauth2"
    )
    connector_connection_service.save_oauth_connection(
        test_db,
        slug="stable",
        user_id=test_user.id,
        access_token="token",
        refresh_token=None,
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=None,
        oauth_registration_id=_registration_id(test_db, "stable"),
    )

    class Tool:
        name = "search"
        title = "Search"
        description = ""
        inputSchema = {"type": "object", "properties": {}}
        annotations = None

    upstream = _discovery_mock([Tool()])
    monkeypatch.setattr(ConnectorRuntimeService, "_upstream_tools", upstream)
    await ConnectorRuntimeService.list_tools(test_db, test_user)

    cached = connector_connection_service.get(
        test_db, slug="stable", user_id=test_user.id
    )
    assert cached is not None
    payload = dict(cached.row.json or {})
    spec = dict(payload.get("spec") or {})
    spec["toolsDiscoveredAt"] = "2020-01-01T00:00:00+00:00"
    payload["spec"] = spec
    cached.row.json = payload
    test_db.commit()
    connector_connection_service.record_tool_error(test_db, cached, "boom")

    await ConnectorRuntimeService.list_tools(test_db, test_user)

    refreshed = connector_connection_service.get(
        test_db, slug="stable", user_id=test_user.id
    )
    assert refreshed is not None
    assert refreshed.last_error is None
    refreshed_spec = dict((refreshed.row.json or {}).get("spec") or {})
    assert refreshed_spec["toolsDiscoveredAt"] != "2020-01-01T00:00:00+00:00"
    assert refreshed.tool_summaries == cached.tool_summaries
    assert upstream.await_count == 2


@pytest.mark.asyncio
async def test_tool_discovery_isolates_an_unavailable_app(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    unavailable = _app(id=1, slug="offline", name="Offline")
    healthy = _app(id=2, slug="docs", name="Docs")
    user = SimpleNamespace(id=7)

    class Tool:
        name = "search"
        title = "Search"
        description = "Search docs"
        inputSchema = {"type": "object", "properties": {}}
        annotations = None

    async def upstream_tools(_db, app, _user):
        if app.slug == "offline":
            raise HTTPException(502, "upstream unavailable")
        return ConnectorDiscovery([Tool()], None)

    monkeypatch.setattr(
        ConnectorRuntimeService,
        "_connected_apps",
        lambda _db, _user: ([unavailable, healthy], {}),
    )
    monkeypatch.setattr(
        ConnectorRuntimeService,
        "_upstream_tools",
        upstream_tools,
    )
    monkeypatch.setattr(
        ConnectorRuntimeService,
        "_cache_tool_summaries",
        AsyncMock(),
    )

    tools = await ConnectorRuntimeService.list_tools(object(), user)

    assert [tool.name for tool in tools] == ["docs__search"]


@pytest.mark.asyncio
async def test_lists_every_upstream_tool_page() -> None:
    first = SimpleNamespace(name="first")
    second = SimpleNamespace(name="second")
    session = SimpleNamespace(
        list_tools=AsyncMock(
            side_effect=[
                SimpleNamespace(tools=[first], nextCursor="page-2"),
                SimpleNamespace(tools=[second], nextCursor=None),
            ]
        )
    )

    tools = await ConnectorRuntimeService._list_all_tools(session)

    assert tools == [first, second]
    assert session.list_tools.await_args_list[0].kwargs == {"cursor": None}
    assert session.list_tools.await_args_list[1].kwargs == {"cursor": "page-2"}


@pytest.mark.asyncio
async def test_rejects_repeated_upstream_tool_cursor() -> None:
    session = SimpleNamespace(
        list_tools=AsyncMock(
            side_effect=[
                SimpleNamespace(tools=[], nextCursor="page-2"),
                SimpleNamespace(tools=[], nextCursor="page-2"),
            ]
        )
    )

    with pytest.raises(RuntimeError, match="repeated cursor"):
        await ConnectorRuntimeService._list_all_tools(session)


@pytest.mark.asyncio
async def test_mcp_session_initializes_streamable_http_transport(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import mcp
    from mcp.client import streamable_http

    observed: dict[str, object] = {}

    @asynccontextmanager
    async def fake_transport(**kwargs):
        observed["transport"] = kwargs
        yield ("read-stream", "write-stream", lambda: None)

    class FakeClientSession:
        def __init__(self, read_stream, write_stream, read_timeout_seconds):
            observed["session"] = (
                read_stream,
                write_stream,
                read_timeout_seconds.total_seconds(),
            )

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        async def initialize(self):
            observed["initialized"] = True

    monkeypatch.setattr(streamable_http, "streamablehttp_client", fake_transport)
    monkeypatch.setattr(mcp, "ClientSession", FakeClientSession)

    async with ConnectorRuntimeService._mcp_session(
        {
            "type": "streamable-http",
            "url": "https://mcp.example.test/tools",
            "headers": {"Authorization": "Bearer secret"},
        }
    ):
        pass

    transport_kwargs = dict(observed["transport"])
    factory = transport_kwargs.pop("httpx_client_factory")
    assert transport_kwargs == {
        "url": "https://mcp.example.test/tools",
        "headers": {"Authorization": "Bearer secret"},
        "timeout": 30,
        "sse_read_timeout": 180,
    }
    client = factory()
    assert isinstance(client, httpx.AsyncClient)
    assert client.trust_env is False
    assert isinstance(client._transport, httpx.AsyncHTTPTransport)
    assert client._transport._pool._retries == CONNECTOR_CONNECT_RETRIES
    await client.aclose()
    assert observed["session"] == ("read-stream", "write-stream", 180.0)
    assert observed["initialized"] is True


@pytest.mark.asyncio
async def test_server_config_sends_trusted_user_headers_without_opt_in(
    test_db: Session, test_user: User
) -> None:
    app = _app(
        slug="sites",
        name="Sites",
        provider_headers_encrypted=_encrypt_json({"X-Provider": "configured"}),
    )

    config, attempted = await ConnectorRuntimeService._server_config(
        test_db, app, test_user
    )

    assert attempted is None
    assert config["headers"] == {
        "X-Provider": "configured",
        "X-Wegent-Username": test_user.user_name,
        "X-Wegent-User-Id": str(test_user.id),
    }


@pytest.mark.asyncio
async def test_oauth_server_config_uses_user_token_with_identity_headers(
    test_db: Session,
    test_user: User,
) -> None:
    app = _app(slug="github", auth_type="oauth2")
    connector_connection_service.save_oauth_connection(
        test_db,
        slug="github",
        user_id=test_user.id,
        access_token="github-user-token",
        refresh_token=None,
        token_type="bearer",
        granted_scopes=["repo"],
        external_account_name="octocat",
        expires_at=None,
        oauth_registration_id=42,
    )

    config, attempted = await ConnectorRuntimeService._server_config(
        test_db, app, test_user
    )

    assert attempted is not None
    assert attempted.access_token() == "github-user-token"
    assert config["headers"] == {
        "Authorization": "Bearer github-user-token",
        "X-Wegent-Username": test_user.user_name,
        "X-Wegent-User-Id": str(test_user.id),
    }


@pytest.mark.asyncio
async def test_clear_client_blocks_cached_discovery_and_unexpired_grant(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app = _create_app(
        test_db, test_admin_user, slug="tickets", name="Tickets", auth_type="oauth2"
    )
    registration = registrations.save_registration(
        test_db,
        app,
        "tickets-client",
        {"client_id": "tickets", "resource": app.mcp_url},
    )
    grant = connector_connection_service.save_oauth_connection(
        test_db,
        slug=app.slug,
        user_id=test_user.id,
        access_token="still-valid",
        refresh_token="old-refresh",
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(hours=1),
        oauth_registration_id=registration["registration_id"],
    )
    connector_connection_service.save_tool_summaries(
        test_db, grant, [{"name": "tickets__search", "rawToolName": "search"}]
    )
    send = AsyncMock(side_effect=AssertionError("must not contact the provider"))
    monkeypatch.setattr(httpx.AsyncClient, "send", send)
    assert await ConnectorRuntimeService.list_tools(test_db, test_user)
    connection = test_db.connection()
    query_count = 0

    def record_statement(*_args):
        nonlocal query_count
        query_count += 1

    event.listen(connection, "before_cursor_execute", record_statement)
    try:
        config, _ = await ConnectorRuntimeService._server_config(
            test_db, app, test_user
        )
    finally:
        event.remove(connection, "before_cursor_execute", record_statement)

    assert config["headers"]["Authorization"] == "Bearer still-valid"
    assert query_count == 1

    connector_app_service.update_app(
        test_db, app, ConnectorAppUpdate(clear_oauth_client=True)
    )

    assert await ConnectorRuntimeService.list_tools(test_db, test_user) == []
    with pytest.raises(HTTPException) as failure:
        await ConnectorRuntimeService._server_config(test_db, app, test_user)
    assert failure.value.status_code == 401
    send.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("binding_valid", "expected_status"), [(False, 401), (True, 503)]
)
async def test_expired_oauth_credential_reports_reauthorization_only_for_stale_binding(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    binding_valid: bool,
    expected_status: int,
) -> None:
    app = _create_app(
        test_db, test_admin_user, slug="tickets", name="Tickets", auth_type="oauth2"
    )
    registration = registrations.save_registration(
        test_db,
        app,
        "tickets-client",
        {
            "client_id": "tickets-client",
            "resource": app.mcp_url,
            "token_endpoint": "https://example.test/oauth/token",
        },
    )
    connector_connection_service.save_oauth_connection(
        test_db,
        slug=app.slug,
        user_id=test_user.id,
        access_token="expired-access",
        refresh_token="stored-refresh",
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=datetime.now(timezone.utc).replace(tzinfo=None)
        - timedelta(seconds=1),
        oauth_registration_id=registration["registration_id"],
    )
    if not binding_valid:
        connector_app_service.update_app(
            test_db, app, ConnectorAppUpdate(clear_oauth_client=True)
        )
    send = AsyncMock(side_effect=httpx.ConnectError("provider temporarily unavailable"))
    monkeypatch.setattr(httpx.AsyncClient, "send", send)

    with pytest.raises(HTTPException) as failure:
        await ConnectorRuntimeService._server_config(test_db, app, test_user)

    assert failure.value.status_code == expected_status
    assert send.await_count == int(binding_valid)
    grant = connector_connection_service.get(
        test_db, slug=app.slug, user_id=test_user.id
    )
    assert grant.refresh_token() == "stored-refresh"


@pytest.mark.asyncio
async def test_call_preserves_mcp_content_and_error_state(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _create_app(
        test_db,
        test_admin_user,
        slug="tickets",
        name="Tickets",
        tool_allowlist=["search"],
    )
    tool = SimpleNamespace(name="search")

    class ContentBlock:
        def model_dump(self, mode: str, by_alias: bool, exclude_none: bool):
            assert mode == "json"
            assert by_alias is True
            assert exclude_none is True
            return {"type": "resource_link", "uri": "https://example.test/T-1"}

    session = SimpleNamespace(
        list_tools=AsyncMock(
            return_value=SimpleNamespace(tools=[tool], nextCursor=None)
        ),
        call_tool=AsyncMock(
            return_value=SimpleNamespace(
                content=[ContentBlock()],
                structuredContent={"ticket": {"id": "T-1"}},
                isError=True,
            )
        ),
    )

    @asynccontextmanager
    async def fake_session(_: dict):
        yield session

    monkeypatch.setattr(ConnectorRuntimeService, "_mcp_session", fake_session)

    content, structured_content, is_error = await ConnectorRuntimeService.call_tool(
        test_db, test_user, "tickets__search", {"query": "T-1"}
    )

    assert content == [{"type": "resource_link", "uri": "https://example.test/T-1"}]
    assert structured_content == {"ticket": {"id": "T-1"}}
    assert is_error is True
    session.call_tool.assert_awaited_once_with("search", {"query": "T-1"})


@pytest.mark.asyncio
async def test_call_tool_surfaces_upstream_auth_error_as_401(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _create_app(
        test_db,
        test_admin_user,
        slug="tickets",
        name="Tickets",
        auth_type="oauth2",
    )
    connector_connection_service.save_oauth_connection(
        test_db,
        slug="tickets",
        user_id=test_user.id,
        access_token="stale-token",
        refresh_token=None,
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=None,
        oauth_registration_id=_registration_id(test_db, "tickets"),
    )
    tool = SimpleNamespace(name="search")
    session = SimpleNamespace(
        list_tools=AsyncMock(
            return_value=SimpleNamespace(tools=[tool], nextCursor=None)
        ),
        call_tool=AsyncMock(side_effect=RuntimeError("upstream returned 401")),
    )

    @asynccontextmanager
    async def fake_session(_: dict):
        yield session

    monkeypatch.setattr(ConnectorRuntimeService, "_mcp_session", fake_session)

    with pytest.raises(HTTPException) as exc_info:
        await ConnectorRuntimeService.call_tool(
            test_db, test_user, "tickets__search", {}
        )

    assert exc_info.value.status_code == 401
    connection = connector_connection_service.get(
        test_db, slug="tickets", user_id=test_user.id
    )
    assert connection is not None
    assert connection.status == "expired"


@pytest.mark.asyncio
async def test_undecryptable_token_reports_configuration_error(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
) -> None:
    """A token written under a different key is an environment fault."""
    app = _create_app(
        test_db, test_admin_user, slug="tickets", name="Tickets", auth_type="oauth2"
    )
    connection = connector_connection_service.save_oauth_connection(
        test_db,
        slug="tickets",
        user_id=test_user.id,
        access_token="issued-elsewhere",
        refresh_token=None,
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=None,
        oauth_registration_id=_registration_id(test_db, "tickets"),
    )
    stored = dict(connection.row.json)
    stored["spec"] = {
        **stored["spec"],
        "accessTokenEncrypted": "bm90LWEtcmVhbC1jaXBoZXJ0ZXh0LXBhZGRpbmc=",
    }
    connection.row.json = stored
    test_db.commit()

    with pytest.raises(HTTPException) as exc_info:
        await ConnectorRuntimeService._server_config(test_db, app, test_user)

    assert exc_info.value.status_code == 503
    assert "cannot be decrypted" in exc_info.value.detail
    # The stored grant is intact: the key configuration is what is wrong.
    refreshed = connector_connection_service.get(
        test_db, slug="tickets", user_id=test_user.id
    )
    assert refreshed is not None
    assert refreshed.status == "connected"


def test_undecryptable_refresh_token_is_treated_as_missing(
    test_db: Session,
    test_user: User,
) -> None:
    """Only a decryptable refresh token may reach the token endpoint."""
    connection = connector_connection_service.save_oauth_connection(
        test_db,
        slug="tickets",
        user_id=test_user.id,
        access_token="issued-here",
        refresh_token="refresh-issued-here",
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=None,
        oauth_registration_id=42,
    )
    assert connection.refresh_token() == "refresh-issued-here"

    stored = dict(connection.row.json)
    stored["spec"] = {
        **stored["spec"],
        "refreshTokenEncrypted": "bm90LWEtcmVhbC1jaXBoZXJ0ZXh0LXBhZGRpbmc=",
    }
    connection.row.json = stored
    test_db.commit()

    refreshed = connector_connection_service.get(
        test_db, slug="tickets", user_id=test_user.id
    )
    assert refreshed is not None
    assert refreshed.access_token() == "issued-here"
    assert refreshed.refresh_token() is None


@pytest.mark.asyncio
async def test_discovery_maps_transport_auth_error_to_401(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """MCP raises through an ExceptionGroup, so the 401 hides one level down."""
    app = _create_app(
        test_db,
        test_admin_user,
        slug="tickets",
        name="Tickets",
        auth_type="oauth2",
    )
    connector_connection_service.save_oauth_connection(
        test_db,
        slug="tickets",
        user_id=test_user.id,
        access_token="stale-token",
        refresh_token=None,
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=None,
        oauth_registration_id=_registration_id(test_db, "tickets"),
    )
    request = httpx.Request("POST", "https://mcp.example.test/tickets")
    upstream_error = httpx.HTTPStatusError(
        "Client error '401 Unauthorized'",
        request=request,
        response=httpx.Response(401, request=request),
    )
    grouped = _exception_group(
        "unhandled errors in a TaskGroup (1 sub-exception)", upstream_error
    )

    @asynccontextmanager
    async def failing_session(_: dict):
        raise grouped
        yield  # pragma: no cover

    monkeypatch.setattr(ConnectorRuntimeService, "_mcp_session", failing_session)

    with pytest.raises(HTTPException) as exc_info:
        await ConnectorRuntimeService._upstream_tools(test_db, app, test_user)

    assert exc_info.value.status_code == 401
    connection = connector_connection_service.get(
        test_db, slug="tickets", user_id=test_user.id
    )
    assert connection is not None
    assert connection.status == "expired"


@pytest.mark.asyncio
async def test_rejects_direct_calls_outside_tool_allowlist(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
) -> None:
    _create_app(
        test_db,
        test_admin_user,
        slug="tickets",
        name="Tickets",
        tool_allowlist=["search"],
    )

    with pytest.raises(HTTPException) as exc_info:
        await ConnectorRuntimeService.call_tool(
            test_db, test_user, "tickets__delete", {}
        )

    assert exc_info.value.status_code == 403


@pytest.mark.asyncio
async def test_http_connector_lists_and_calls_configured_tool(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _create_app(
        test_db,
        test_admin_user,
        slug="ticket-api",
        name="Ticket API",
        transport="http",
        tool_allowlist=["get_ticket"],
        http_tools=[
            {
                "name": "get_ticket",
                "description": "Get a ticket",
                "method": "GET",
                "path": "/tickets/{id}",
                "input_schema": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"},
                        "expand": {"type": "boolean"},
                    },
                    "required": ["id"],
                },
                "argument_locations": {"id": "path", "expand": "query"},
                "timeout_seconds": 15,
            },
            {
                "name": "delete_ticket",
                "method": "DELETE",
                "path": "/tickets/{id}",
                "input_schema": {
                    "type": "object",
                    "properties": {"id": {"type": "string"}},
                    "required": ["id"],
                },
                "argument_locations": {"id": "path"},
            },
        ],
    )

    async def send(
        _client: httpx.AsyncClient,
        request: httpx.Request,
        *,
        stream: bool,
    ) -> httpx.Response:
        assert stream is True
        assert request.method == "GET"
        assert str(request.url) == (
            "https://mcp.example.test/ticket-api/tickets/T%2F42?expand=true"
        )
        assert request.content == b""
        return httpx.Response(
            200,
            json={"id": "T/42", "title": "HTTP adapter works"},
            request=request,
        )

    monkeypatch.setattr(httpx.AsyncClient, "send", send)

    tools = await ConnectorRuntimeService.list_tools(test_db, test_user)
    content, structured, is_error = await ConnectorRuntimeService.call_tool(
        test_db,
        test_user,
        "ticket-api__get_ticket",
        {"id": "T/42", "expand": True},
    )

    assert [tool.name for tool in tools] == ["ticket-api__get_ticket"]
    assert content[0]["type"] == "text"
    assert structured == {
        "status_code": 200,
        "data": {"id": "T/42", "title": "HTTP adapter works"},
    }
    assert is_error is False


@pytest.mark.asyncio
async def test_http_connector_validates_arguments_before_request(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    definition = ConnectorRuntimeService._http_tool_definition(
        _app(
            http_tools=[
                {
                    "name": "lookup",
                    "method": "GET",
                    "path": "/lookup",
                    "input_schema": {
                        "type": "object",
                        "properties": {"query": {"type": "string"}},
                        "required": ["query"],
                    },
                }
            ]
        ),
        "lookup",
    )
    send = AsyncMock()
    monkeypatch.setattr(httpx.AsyncClient, "send", send)

    with pytest.raises(HTTPException) as exc_info:
        await ConnectorRuntimeService._call_http_tool(
            {"url": "https://search.example.test", "headers": {}},
            definition,
            {"query": 42},
        )

    assert exc_info.value.status_code == 422
    send.assert_not_awaited()


@pytest.mark.asyncio
async def test_http_connector_auth_error_expires_the_used_grant(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Plain HTTP connectors follow the same 401 recovery path as MCP."""
    _create_app(
        test_db,
        test_admin_user,
        slug="ticket-api",
        name="Ticket API",
        transport="http",
        auth_type="oauth2",
        http_tools=[
            {
                "name": "get_ticket",
                "method": "GET",
                "path": "/tickets/current",
            }
        ],
    )
    connector_connection_service.save_oauth_connection(
        test_db,
        slug="ticket-api",
        user_id=test_user.id,
        access_token="stale-token",
        refresh_token="refresh-token",
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=None,
        oauth_registration_id=_registration_id(test_db, "ticket-api"),
    )

    async def send(
        _client: httpx.AsyncClient,
        request: httpx.Request,
        *,
        stream: bool,
    ) -> httpx.Response:
        assert request.headers["Authorization"] == "Bearer stale-token"
        return httpx.Response(401, text="expired", request=request)

    monkeypatch.setattr(httpx.AsyncClient, "send", send)
    with pytest.raises(HTTPException) as exc_info:
        await ConnectorRuntimeService.call_tool(
            test_db, test_user, "ticket-api__get_ticket", {}
        )

    assert exc_info.value.status_code == 401
    connection = connector_connection_service.get(
        test_db, slug="ticket-api", user_id=test_user.id
    )
    assert connection is not None
    assert connection.status == "expired"
    assert connection.refresh_token() == "refresh-token"


@pytest.mark.asyncio
async def test_probe_app_records_a_failed_upstream_probe(
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A retry against a still-broken upstream must keep the error visible."""
    app = _create_app(
        test_db, test_admin_user, slug="probe-down", name="Probe", auth_type="oauth2"
    )
    connector_connection_service.save_oauth_connection(
        test_db,
        slug="probe-down",
        user_id=test_user.id,
        access_token="token",
        refresh_token=None,
        token_type="bearer",
        granted_scopes=[],
        external_account_name=None,
        expires_at=None,
        oauth_registration_id=42,
    )
    monkeypatch.setattr(
        ConnectorRuntimeService,
        "refresh_tool_summary_cache",
        AsyncMock(side_effect=HTTPException(502, "upstream unavailable")),
    )

    await ConnectorRuntimeService.probe_app(test_db, app, test_user)

    connection = connector_connection_service.get(
        test_db, slug="probe-down", user_id=test_user.id
    )
    assert connection is not None
    assert connection.last_error and "502" in connection.last_error
