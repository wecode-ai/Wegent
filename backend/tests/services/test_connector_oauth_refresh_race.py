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

import httpx
import pytest
from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.kind import Kind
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
    class Client:
        async def __aenter__(self) -> "Client":
            return self

        async def __aexit__(self, *_args) -> None:
            return None

        async def post(self, url: str, **kwargs: Any) -> httpx.Response:
            return httpx.Response(
                200,
                request=httpx.Request("POST", url),
                json=on_post(kwargs["data"]),
            )

    monkeypatch.setattr(
        "app.services.connector_oauth.httpx.AsyncClient",
        lambda **_kwargs: Client(),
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
async def test_lease_wait_reuses_an_access_only_reauthorization(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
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
        return "pending", None

    monkeypatch.setattr(connector_refresh_lease, "claim", pending)
    current = await ConnectorOAuthService.refresh_connection(test_db, stale)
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
@pytest.mark.parametrize("replace_legacy", [False, True])
async def test_refresh_does_not_bind_a_client_changed_during_exchange(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    replace_legacy: bool,
) -> None:
    _create_app(test_db, test_user)
    stale = _connect(test_db, test_user, access="A0", refresh="R0")
    if replace_legacy:
        app = connector_app_service.get_app_by_slug(test_db, SLUG)
        registration = test_db.get(Kind, stale.oauth_registration_id)
        app.row.json = {
            **app.row.json,
            "spec": {
                **app.row.json["spec"],
                "oauthClientEncrypted": registration.json["spec"]["clientEncrypted"],
                "legacyDcrRegistrationId": registration.id,
            },
        }
        test_db.commit()
        monkeypatch.setattr(
            settings,
            "CONNECTOR_OAUTH_LEGACY_REDIRECT_URI",
            "https://callback.example.test",
        )
        monkeypatch.setattr(settings, "CONNECTOR_OAUTH_LEGACY_SLUGS", SLUG)

    def clear_client(_form):
        with _competing_writer(test_db) as writer:
            app = connector_app_service.get_app_by_slug(writer, SLUG)
            if replace_legacy:
                app.row.json = {
                    **app.row.json,
                    "spec": {
                        **app.row.json["spec"],
                        "oauthClientEncrypted": "replacement-ciphertext",
                    },
                }
                writer.commit()
            else:
                connector_app_service.update_app(
                    writer, app, ConnectorAppUpdate(clear_oauth_client=True)
                )
        return {"access_token": "A1", "refresh_token": "R1"}

    _install_token_endpoint(monkeypatch, clear_client)
    assert await ConnectorOAuthService.refresh_connection(test_db, stale) is None
    current = _current(test_db, test_user)
    assert current.access_token() == "A0"
    assert current.row.json["spec"]["oauthRefreshOwner"]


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
async def test_rate_limited_refresh_keeps_the_grant_for_a_successful_retry(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A 429 is temporary throttling, not a revoked refresh token."""
    _create_app(test_db, test_user)
    stale = _connect(test_db, test_user, access="A0", refresh="R0")
    responses = [
        _rate_limit_error(429, {"error": "invalid_grant"}),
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
    assert throttled.status == "expired"
    assert throttled.refresh_token() == "R0"
    assert f"connector={SLUG} upstream_http_status=429" in caplog.text
    assert "upstream_request_id=upstream-429-test" in caplog.text
    assert "invalid_grant" not in caplog.text

    refreshed = await ConnectorOAuthService.refresh_connection(test_db, throttled)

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
