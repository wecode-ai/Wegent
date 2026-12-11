"""Refresh results must never overwrite a newer committed grant.

The Python refresh path is the one Wework's local executor actually calls, so
the same compare-and-set invariant the Rust refactor introduced has to hold
here: a refresh that lost the race against another refresh, a re-authorization
or a disconnect drops its own result.
"""

import asyncio
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Iterator
from urllib.parse import parse_qs

import httpx
import pytest
from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.models.user import User
from app.schemas.connector import ConnectorAppUpdate, ConnectorAppWrite
from app.services import connector_oauth_registrations as registrations
from app.services import connector_refresh_lease
from app.services.connector_apps import connector_app_service
from app.services.connector_connections import connector_connection_service
from app.services.connector_oauth import ConnectorOAuthService
from app.services.connector_runtime import ConnectorRuntimeService

SLUG = "race-connector"


def _create_app(db: Session, user: User) -> None:
    app = connector_app_service.create_app(
        db,
        ConnectorAppWrite.model_validate(
            {
                "slug": SLUG,
                "name": "Race Connector",
                "mcp_url": "https://race.example.test/mcp",
                "auth_type": "oauth2",
            }
        ),
        user,
    )
    registrations.save_registration(
        db,
        app,
        "fixture",
        {
            "issuer": "https://race.example.test",
            "resource": app.mcp_url,
            "token_endpoint": "https://race.example.test/token",
            "client_id": "race-client",
            "redirect_uri": "https://callback.example.test",
        },
    )
    registrations.mark_registered(app)
    db.commit()


def _connect(db: Session, user: User, *, access: str, refresh: str):
    app = connector_app_service.get_app_by_slug(db, SLUG)
    registration = registrations.compatible_client(db, app, "fixture")
    return connector_connection_service.save_oauth_connection(
        db,
        slug=SLUG,
        user_id=user.id,
        access_token=access,
        refresh_token=refresh,
        token_type="bearer",
        granted_scopes=["race:read"],
        external_account_name="race@example.test",
        expires_at=datetime.now(timezone.utc).replace(tzinfo=None)
        - timedelta(seconds=1),
        oauth_registration_id=registration["registration_id"],
    )


def _current(db: Session, user: User):
    db.expire_all()
    return connector_connection_service.get(db, slug=SLUG, user_id=user.id)


@contextmanager
def _competing_writer(db: Session) -> Iterator[Session]:
    """Commit with an independent session inside the test's transaction."""
    with Session(
        bind=db.get_bind(), join_transaction_mode="create_savepoint"
    ) as competing:
        yield competing


def _install_token_endpoint(
    monkeypatch: pytest.MonkeyPatch,
    on_post: Callable[[dict[str, Any]], dict[str, Any]],
) -> None:
    def handle(request: httpx.Request) -> httpx.Response:
        data = {
            key: values[0] for key, values in parse_qs(request.content.decode()).items()
        }
        return httpx.Response(200, json=on_post(data))

    monkeypatch.setattr(
        "app.services.connector_oauth.create_connector_http_client",
        lambda **kwargs: httpx.AsyncClient(
            transport=httpx.MockTransport(handle), **kwargs
        ),
    )


@pytest.mark.asyncio
async def test_dynamic_refresh_shares_one_exchange_between_sessions(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    _create_app(test_db, test_user)
    original = _connect(test_db, test_user, access="A0", refresh="R0")
    exchange_started = asyncio.Event()
    second_claimed = asyncio.Event()
    actual_claim = connector_refresh_lease.claim
    sent = []

    def claim(db, connection_id, refresh):
        result = actual_claim(db, connection_id, refresh)
        if result[0] == "pending":
            second_claimed.set()
        return result

    async def send(_client, request, **_kwargs):
        sent.append(request)
        exchange_started.set()
        await second_claimed.wait()
        return httpx.Response(
            200,
            request=request,
            json={"access_token": "A1", "refresh_token": "R1", "expires_in": 3600},
        )

    monkeypatch.setattr(connector_refresh_lease, "claim", claim)
    monkeypatch.setattr(httpx.AsyncClient, "send", send)

    async def refresh_in_another_session():
        await exchange_started.wait()
        with _competing_writer(test_db) as db:
            return await ConnectorOAuthService.refresh_connection(
                db, _current(db, test_user)
            )

    first, second = await asyncio.wait_for(
        asyncio.gather(
            ConnectorOAuthService.refresh_connection(test_db, original),
            refresh_in_another_session(),
        ),
        timeout=3,
    )

    assert len(sent) == 1
    assert first.refresh_token() == second.refresh_token() == "R1"
    assert first.oauth_registration_id == second.oauth_registration_id


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "app_update",
    [
        None,
        ConnectorAppUpdate(enabled=False),
        ConnectorAppUpdate(clear_oauth_client=True),
    ],
)
async def test_lease_wait_validates_binding_before_reusing_reauthorization(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    app_update: ConnectorAppUpdate | None,
) -> None:
    _create_app(test_db, test_user)
    stale = _connect(test_db, test_user, access="A0", refresh="R0")

    def pending(db, _id, _grant):
        connector_connection_service.save_oauth_connection(
            db,
            slug=SLUG,
            user_id=test_user.id,
            access_token="A1",
            refresh_token=None,
            token_type="bearer",
            granted_scopes=[],
            external_account_name=None,
            expires_at=None,
            oauth_registration_id=stale.oauth_registration_id,
        )
        if app_update is not None:
            app = connector_app_service.get_app_by_slug(db, SLUG)
            connector_app_service.update_app(db, app, app_update)
        return "pending", None

    monkeypatch.setattr(connector_refresh_lease, "claim", pending)
    current = await ConnectorOAuthService.refresh_connection(test_db, stale)
    if app_update is not None:
        assert current is None
        return
    assert current is not None
    assert current.access_token() == "A1"
    assert current.refresh_token() is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "malformed",
    [
        {"expires_in": "invalid"},
        {"expires_in": 315576000000},
        {"refresh_token": {"value": "R1"}},
        {"refresh_token": ""},
        {"access_token": 1},
        {"error": "temporarily_unavailable"},
        {"error": "invalid_grant"},
    ],
)
async def test_malformed_rotation_does_not_allow_old_token_replay(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch, malformed: dict
) -> None:
    _create_app(test_db, test_user)
    connection = _connect(test_db, test_user, access="A0", refresh="R0")
    sent = []

    def malformed_response(form):
        sent.append(form)
        return {
            "access_token": "A1",
            "refresh_token": "R1",
            **malformed,
        }

    _install_token_endpoint(monkeypatch, malformed_response)
    assert await ConnectorOAuthService.refresh_connection(test_db, connection) is None
    after_failure = _current(test_db, test_user)
    assert after_failure.row.json["spec"]["oauthRefreshOwner"]
    assert (
        await ConnectorOAuthService.refresh_connection(test_db, after_failure) is None
    )
    assert len(sent) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("disable_only", [False, True])
async def test_refresh_respects_client_edits_during_exchange(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    disable_only: bool,
) -> None:
    _create_app(test_db, test_user)
    stale = _connect(test_db, test_user, access="A0", refresh="R0")

    def edit_app(_form):
        with _competing_writer(test_db) as writer:
            app = connector_app_service.get_app_by_slug(writer, SLUG)
            change = (
                ConnectorAppUpdate(enabled=False)
                if disable_only
                else ConnectorAppUpdate(clear_oauth_client=True)
            )
            connector_app_service.update_app(writer, app, change)
        return {"access_token": "A1", "refresh_token": "R1"}

    _install_token_endpoint(monkeypatch, edit_app)
    assert await ConnectorOAuthService.refresh_connection(test_db, stale) is None
    current = _current(test_db, test_user)
    assert current.access_token() == ("A1" if disable_only else "A0")
    assert current.refresh_token() == ("R1" if disable_only else "R0")
    assert bool(current.row.json["spec"].get("oauthRefreshOwner")) is not disable_only


@pytest.mark.asyncio
async def test_late_rejection_keeps_the_newer_grant(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A stale 4xx must not clear the refresh token another request rotated."""
    _create_app(test_db, test_user)
    stale = _connect(test_db, test_user, access="A0", refresh="R0")

    def rotate_then_reject(_data: dict[str, Any]) -> dict[str, Any]:
        with _competing_writer(test_db) as competing:
            _connect(competing, test_user, access="A1", refresh="R1")
        return {"error": "invalid_grant"}

    _install_token_endpoint(monkeypatch, rotate_then_reject)

    result = await ConnectorOAuthService.refresh_connection(test_db, stale)

    current = _current(test_db, test_user)
    assert current is not None
    assert current.access_token() == "A1"
    assert current.refresh_token() == "R1"
    assert current.status == "connected"
    # The caller keeps working with the credentials that won the race.
    assert result is not None
    assert result.access_token() == "A1"


@pytest.mark.asyncio
async def test_late_success_keeps_the_newer_grant(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A refresh that finished after a re-authorization cannot replace it."""
    _create_app(test_db, test_user)
    stale = _connect(test_db, test_user, access="A0", refresh="R0")

    def reauthorize_then_succeed(_data: dict[str, Any]) -> dict[str, Any]:
        with _competing_writer(test_db) as competing:
            connector_connection_service.save_oauth_connection(
                competing,
                slug=SLUG,
                user_id=test_user.id,
                access_token="A1",
                refresh_token="R1",
                token_type="bearer",
                granted_scopes=["race:read"],
                external_account_name="other@example.test",
                expires_at=None,
            )
        return {"access_token": "A_late", "refresh_token": "R_late", "expires_in": 3600}

    _install_token_endpoint(monkeypatch, reauthorize_then_succeed)

    result = await ConnectorOAuthService.refresh_connection(test_db, stale)

    current = _current(test_db, test_user)
    assert current is not None
    assert current.access_token() == "A1"
    assert current.refresh_token() == "R1"
    assert current.external_account_name == "other@example.test"
    assert result is not None
    assert result.access_token() == "A1"


@pytest.mark.asyncio
async def test_refresh_result_does_not_revive_a_disconnected_connection(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Disconnecting while the token endpoint is in flight stays disconnected."""
    _create_app(test_db, test_user)
    stale = _connect(test_db, test_user, access="A0", refresh="R0")

    def disconnect_then_succeed(_data: dict[str, Any]) -> dict[str, Any]:
        with _competing_writer(test_db) as competing:
            connector_connection_service.disconnect(
                competing, slug=SLUG, user_id=test_user.id
            )
        return {"access_token": "A_late", "refresh_token": "R_late", "expires_in": 3600}

    _install_token_endpoint(monkeypatch, disconnect_then_succeed)

    result = await ConnectorOAuthService.refresh_connection(test_db, stale)

    assert result is None
    assert _current(test_db, test_user) is None


@pytest.mark.asyncio
async def test_rejected_grant_is_cleared_when_nothing_else_changed(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The failure path still marks a genuinely rejected grant unusable."""
    _create_app(test_db, test_user)
    stale = _connect(test_db, test_user, access="A0", refresh="R0")

    _install_token_endpoint(monkeypatch, lambda _data: {"error": "invalid_grant"})

    assert await ConnectorOAuthService.refresh_connection(test_db, stale) is None

    current = _current(test_db, test_user)
    assert current is not None
    assert current.status == "expired"
    assert current.refresh_token() is None


@pytest.mark.asyncio
async def test_transport_failure_keeps_the_refresh_token(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A transient transport error leaves the grant retryable."""
    _create_app(test_db, test_user)
    stale = _connect(test_db, test_user, access="A0", refresh="R0")

    def fail_transport(_data: dict[str, Any]) -> dict[str, Any]:
        raise httpx.ConnectTimeout("timed out")

    _install_token_endpoint(monkeypatch, fail_transport)

    assert await ConnectorOAuthService.refresh_connection(test_db, stale) is None

    current = _current(test_db, test_user)
    assert current is not None
    assert current.status == "expired"
    assert current.refresh_token() == "R0"


@pytest.mark.asyncio
async def test_successful_refresh_keeps_discovered_tools(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Rotating tokens must not drop the discovery another request committed."""
    _create_app(test_db, test_user)
    connection = _connect(test_db, test_user, access="A0", refresh="R0")
    connector_connection_service.save_tool_summaries(
        test_db, connection, [{"name": "race_search", "title": None, "description": ""}]
    )

    _install_token_endpoint(
        monkeypatch,
        lambda _data: {
            "access_token": "A1",
            "refresh_token": "R1",
            "expires_in": 3600,
        },
    )

    stale = _current(test_db, test_user)
    assert stale is not None
    refreshed = await ConnectorOAuthService.refresh_connection(test_db, stale)

    assert refreshed is not None
    assert refreshed.access_token() == "A1"
    assert [tool["name"] for tool in refreshed.tool_summaries] == ["race_search"]


@pytest.mark.asyncio
async def test_a_rejection_committed_first_still_keeps_the_rotated_grant(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The valid rotation survives when the competing rejection lands first.

    A provider rotates the refresh token on first use, so the request that
    loses the race is answered with ``invalid_grant`` for the same starting
    grant. Committing that rejection first must not discard the successful
    rotation that arrives afterwards.
    """
    _create_app(test_db, test_user)
    _connect(test_db, test_user, access="A0", refresh="R0")
    stale = _current(test_db, test_user)
    assert stale is not None
    grant = stale.refresh_token_encrypted

    def reject_while_response_is_in_flight(_data):
        with _competing_writer(test_db) as writer:
            connector_connection_service.reject_refresh_if_current(
                writer,
                connection=stale,
                expected_refresh_token_encrypted=grant,
                clear_refresh_token=True,
            )
            rejected = _current(writer, test_user)
            assert rejected.status == "expired"
            assert rejected.refresh_token() is None
        return {
            "access_token": "A1",
            "refresh_token": "R1",
            "expires_in": 3600,
        }

    _install_token_endpoint(monkeypatch, reject_while_response_is_in_flight)

    refreshed = await ConnectorOAuthService.refresh_connection(test_db, stale)

    current = _current(test_db, test_user)
    assert current is not None
    assert current.status == "connected"
    assert current.access_token() == "A1"
    assert current.refresh_token() == "R1"
    assert refreshed is not None
    assert refreshed.access_token() == "A1"


@pytest.mark.asyncio
async def test_a_rejection_does_not_reopen_a_reauthorized_account(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A delayed rotation cannot replace a grant the user re-authorized."""
    _create_app(test_db, test_user)
    _connect(test_db, test_user, access="A0", refresh="R0")
    stale = _current(test_db, test_user)
    assert stale is not None
    grant = stale.refresh_token_encrypted

    connector_connection_service.reject_refresh_if_current(
        test_db,
        connection=stale,
        expected_refresh_token_encrypted=grant,
        clear_refresh_token=True,
    )
    connector_connection_service.save_oauth_connection(
        test_db,
        slug=SLUG,
        user_id=test_user.id,
        access_token="A2",
        refresh_token="R2",
        token_type="bearer",
        granted_scopes=["race:read"],
        external_account_name="other@example.test",
        expires_at=None,
    )

    _install_token_endpoint(
        monkeypatch,
        lambda _data: {
            "access_token": "A1",
            "refresh_token": "R1",
            "expires_in": 3600,
        },
    )

    await ConnectorOAuthService.refresh_connection(test_db, stale)

    current = _current(test_db, test_user)
    assert current is not None
    assert current.access_token() == "A2"
    assert current.refresh_token() == "R2"
    assert current.external_account_name == "other@example.test"


def _rate_limit_error(
    status_code: int, payload: dict[str, str] | None = None
) -> httpx.HTTPStatusError:
    request = httpx.Request("POST", "https://race.example.test/token")
    response = httpx.Response(
        status_code,
        headers={"Retry-After": "1", "X-Request-ID": "upstream-429-test"},
        request=request,
        json=payload,
    )
    return httpx.HTTPStatusError("limited", request=response.request, response=response)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status_code", "location", "expected_requests", "renewed"),
    [
        (307, "/replacement", 2, True),
        (308, "https://race.example.test/replacement", 2, True),
        (302, "/replacement", 1, False),
        (307, "https://other.example.test/replacement", 1, False),
        (307, "https://race.example.test:9443/replacement", 1, False),
        (307, "/token", 4, False),
        (307, "/unavailable", 2, False),
    ],
)
async def test_dynamic_refresh_follows_only_bounded_same_origin_post_redirects(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    status_code: int,
    location: str,
    expected_requests: int,
    renewed: bool,
) -> None:
    _create_app(test_db, test_user)
    stale = _connect(test_db, test_user, access="A0", refresh="R0")
    requests: list[httpx.Request] = []

    def handle(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if request.url.path == "/unavailable":
            raise httpx.ConnectError("replacement refused connection", request=request)
        if request.url.path == "/token":
            return httpx.Response(
                status_code,
                headers={"Location": location},
                json={"error": "invalid_grant", "padding": "x" * 65536},
            )
        return httpx.Response(200, json={"access_token": "A1", "refresh_token": "R1"})

    monkeypatch.setattr(
        "app.services.connector_oauth.create_connector_http_client",
        lambda **kwargs: httpx.AsyncClient(
            transport=httpx.MockTransport(handle), **kwargs
        ),
    )
    refreshed = await ConnectorOAuthService.refresh_connection(test_db, stale)

    assert (refreshed is not None) == renewed
    assert len(requests) == expected_requests
    for request in requests:
        assert request.url.host == "race.example.test"
        assert request.url.port is None
        assert request.method == "POST"
        assert parse_qs(request.content.decode())["refresh_token"] == ["R0"]
    current = _current(test_db, test_user)
    assert current.refresh_token() == ("R1" if renewed else "R0")
    assert ("oauthRefreshOwner" in current.row.json["spec"]) == (
        location == "/unavailable"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("encoded", [False, True])
async def test_oversized_token_response_stops_reading_and_preserves_lease(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    encoded: bool,
) -> None:
    _create_app(test_db, test_user)
    stale = _connect(test_db, test_user, access="A0", refresh="R0")
    closed = False

    class Body(httpx.AsyncByteStream):
        async def __aiter__(self):
            assert (
                not encoded
            ), "unexpected encoding must be rejected before decompression"
            yield b"x" * 65536
            yield b"x"
            pytest.fail("oversized response was read to the end")

        async def aclose(self):
            nonlocal closed
            closed = True

    def handle(request: httpx.Request) -> httpx.Response:
        assert request.headers["Accept-Encoding"] == "identity"
        headers = {"X-Acs-Request-Id": "upstream-bounded-response"}
        if encoded:
            headers["Content-Encoding"] = "gzip"
        return httpx.Response(200, headers=headers, stream=Body())

    monkeypatch.setattr(
        "app.services.connector_oauth.create_connector_http_client",
        lambda **kwargs: httpx.AsyncClient(
            transport=httpx.MockTransport(handle), **kwargs
        ),
    )
    assert await ConnectorOAuthService.refresh_connection(test_db, stale) is None
    current = _current(test_db, test_user)
    assert closed and current.refresh_token() == "R0"
    assert current.row.json["spec"]["oauthRefreshOwner"]
    assert f"connector={SLUG} upstream_http_status=200" in caplog.text
    assert "upstream_request_id=upstream-bounded-response" in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize("rotated", [False, True])
async def test_rate_limited_refresh_retries_only_without_rotation(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    rotated: bool,
) -> None:
    """A 429 is temporary throttling, not a revoked refresh token."""
    _create_app(test_db, test_user)
    stale = _connect(test_db, test_user, access="A0", refresh="R0")
    failure = {"error": "invalid_grant"}
    if rotated:
        failure["refresh_token"] = "private-rotated-token"
    responses = [
        _rate_limit_error(429, failure),
        {
            "access_token": "A1",
            "refresh_token": "R1",
            "expires_in": 3600,
        },
    ]

    def next_response(_data: dict[str, Any]) -> dict[str, Any]:
        outcome = responses.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    _install_token_endpoint(monkeypatch, next_response)

    assert await ConnectorOAuthService.refresh_connection(test_db, stale) is None
    throttled = _current(test_db, test_user)
    assert throttled is not None
    assert connector_connection_service.response(throttled).status == "expired"
    assert throttled.status == ("connected" if rotated else "expired")
    assert throttled.refresh_token() == "R0"
    assert f"connector={SLUG} upstream_http_status=429" in caplog.text
    assert "upstream_request_id=upstream-429-test" in caplog.text
    assert "invalid_grant" not in caplog.text
    assert "private-rotated-token" not in caplog.text

    refreshed = await ConnectorOAuthService.refresh_connection(test_db, throttled)

    if rotated:
        assert throttled.row.json["spec"]["oauthRefreshOwner"]
        assert refreshed is None
        assert len(responses) == 1
        return
    assert refreshed is not None
    assert refreshed.access_token() == "A1"
    assert refreshed.refresh_token() == "R1"


@pytest.mark.asyncio
async def test_refresh_transport_failure_logs_only_safe_diagnostics(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    _create_app(test_db, test_user)
    stale = _connect(test_db, test_user, access="A0", refresh="private-refresh")

    def time_out(_data: dict[str, Any]) -> dict[str, Any]:
        raise httpx.ReadTimeout("private-provider-detail")

    _install_token_endpoint(monkeypatch, time_out)

    assert await ConnectorOAuthService.refresh_connection(test_db, stale) is None

    current = _current(test_db, test_user)
    assert current is not None
    assert current.refresh_token() == "private-refresh"
    assert f"connector={SLUG} failure=ReadTimeout trigger=automatic" in caplog.text
    assert "private-" not in caplog.text


@pytest.mark.asyncio
async def test_oauth_error_in_success_response_logs_safe_diagnostics(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    _create_app(test_db, test_user)
    stale = _connect(test_db, test_user, access="A0", refresh="private-refresh")
    _install_token_endpoint(
        monkeypatch,
        lambda _data: {
            "error": "invalid_client",
            "error_description": "private-provider-response",
        },
    )

    assert await ConnectorOAuthService.refresh_connection(test_db, stale) is None

    current = _current(test_db, test_user)
    assert current is not None
    assert current.refresh_token() == "private-refresh"
    assert f"connector={SLUG} upstream_http_status=200" in caplog.text
    assert "private-" not in caplog.text


@pytest.mark.asyncio
async def test_a_rejected_current_grant_still_clears_its_refresh_token(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """invalid_grant remains a real rejection, unlike a transient 429."""
    _create_app(test_db, test_user)
    stale = _connect(test_db, test_user, access="A0", refresh="R0")
    _install_token_endpoint(
        monkeypatch,
        lambda _data: (_ for _ in ()).throw(
            _rate_limit_error(400, {"error": "invalid_grant"})
        ),
    )

    assert await ConnectorOAuthService.refresh_connection(test_db, stale) is None
    rejected = _current(test_db, test_user)
    assert rejected is not None
    assert rejected.refresh_token() is None


@pytest.mark.asyncio
async def test_a_late_tool_401_does_not_expire_a_newer_grant(
    test_db: Session,
    test_user: User,
) -> None:
    """The 401 expires A0, never the A1 grant committed during the call."""
    _create_app(test_db, test_user)
    attempted = _connect(test_db, test_user, access="A0", refresh="R0")

    with _competing_writer(test_db) as competing:
        _connect(competing, test_user, access="A1", refresh="R1")

    assert ConnectorRuntimeService._mark_expired_on_auth_error(
        test_db,
        app=_app(test_db, test_user),
        user=test_user,
        error=RuntimeError("401 unauthorized"),
        attempted=attempted,
    )

    current = _current(test_db, test_user)
    assert current is not None
    assert current.status == "connected"
    assert current.access_token() == "A1"
    assert current.refresh_token() == "R1"


@pytest.mark.asyncio
async def test_tool_request_keeps_its_header_and_attempted_grant_together(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A new grant between config and rejection never receives A0's 401."""
    _create_app(test_db, test_user)
    attempted = _connect(test_db, test_user, access="A0", refresh="R0")
    attempted = connector_connection_service.save_oauth_connection(
        test_db,
        slug=SLUG,
        user_id=test_user.id,
        access_token="A0",
        refresh_token="R0",
        token_type="bearer",
        granted_scopes=["race:read"],
        external_account_name="race@example.test",
        expires_at=datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(hours=1),
        oauth_registration_id=attempted.oauth_registration_id,
    )
    seen = []

    class Session:
        async def list_tools(self, cursor=None):
            return type(
                "Listing",
                (),
                {
                    "tools": [type("Tool", (), {"name": "search"})()],
                    "nextCursor": None,
                },
            )()

        async def call_tool(self, name, arguments):
            raise RuntimeError("401 unauthorized")

    @asynccontextmanager
    async def session(config):
        assert config["headers"]["Authorization"] == "Bearer A0"
        seen.append(config["headers"]["Authorization"])
        with _competing_writer(test_db) as competing:
            connector_connection_service.save_oauth_connection(
                competing,
                slug=SLUG,
                user_id=test_user.id,
                access_token="A1",
                refresh_token="R1",
                token_type="bearer",
                granted_scopes=["race:read"],
                external_account_name="race@example.test",
                expires_at=datetime.now(timezone.utc).replace(tzinfo=None)
                + timedelta(hours=1),
                oauth_registration_id=attempted.oauth_registration_id,
            )
        yield Session()

    monkeypatch.setattr(ConnectorRuntimeService, "_mcp_session", session)
    with pytest.raises(HTTPException) as error:
        await ConnectorRuntimeService.call_tool(
            test_db, test_user, f"{SLUG}__search", {}
        )

    assert error.value.status_code == 401
    assert seen == ["Bearer A0"]
    current = _current(test_db, test_user)
    assert current is not None
    assert current.status == "connected"
    assert current.access_token() == "A1"


@pytest.mark.asyncio
async def test_the_same_grant_rejection_marks_it_expired(
    test_db: Session,
    test_user: User,
) -> None:
    """An upstream 401 still expires the access token that produced it."""
    _create_app(test_db, test_user)
    attempted = _connect(test_db, test_user, access="A0", refresh="R0")

    assert ConnectorRuntimeService._mark_expired_on_auth_error(
        test_db,
        app=_app(test_db, test_user),
        user=test_user,
        error=RuntimeError("401 unauthorized"),
        attempted=attempted,
    )

    current = _current(test_db, test_user)
    assert current is not None
    assert current.status == "expired"
    assert current.access_token() == "A0"
    assert current.refresh_token() == "R0"


def _app(db: Session, user: User):
    return connector_app_service.get_app_by_slug(db, SLUG)
